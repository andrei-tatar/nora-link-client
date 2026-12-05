import {
  BehaviorSubject,
  EMPTY,
  Observable,
  ReplaySubject,
  catchError,
  concat,
  concatMap,
  delay,
  endWith,
  filter,
  finalize,
  first,
  ignoreElements,
  map,
  merge,
  mergeMap,
  of,
  retry,
  share,
  startWith,
  switchMap,
  takeUntil,
  takeWhile,
  tap,
  throwError,
  timer,
} from "rxjs";
import WebSocket from "ws";
import {
  request as httpRequest,
  OutgoingHttpHeaders,
  IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { Socket } from "node:net";
import { stringify as querystringStringify } from "node:querystring";
import { MessageTypes } from "./const";
import { Logger } from "./logger";
import { goIdleAndWaitForSignal } from "./firebase";
import { randomBytes } from "node:crypto";

const HANDSHAKE_TIMEOUT_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
/** max time to wait for the local service to start answering (after the last request byte) */
const RESPONSE_TIMEOUT_MS = 60_000;
/** max time an established http/ws stream may go without any data in either direction */
const STREAM_IDLE_TIMEOUT_MS = 10 * 60_000;
const WATCHDOG_INTERVAL_MS = 5_000;
const STREAM_DONE = 0;

export interface TunnelOptions {
  subdomain: string;
  url: string;
  label: string;
  removeHostHeader?: boolean;
  rejectUnauthorized?: boolean;
}

export interface ClientConnectionOptions {
  agent?: string;
  hostname?: string;
  secure?: boolean;
  apiKey: string;
  tunnels: TunnelOptions[];
  logger?: Logger;
  clientId?: string;
}

export class Client {
  private retryCount = 1;
  private clientId;

  constructor(private options: ClientConnectionOptions) {
    if (!options.agent) {
      const { name, version } = require("../package.json");
      options.agent = `${name}@${version}`;
    }

    this.clientId = options.clientId ?? randomBytes(16).toString("base64url");
  }

  private server$ = new Observable<WebSocket>((observer) => {
    const subdomains = this.options.tunnels.map(
      (v) => `${v.subdomain}|${v.label}`,
    );
    const qs = querystringStringify({ s: subdomains, c: this.clientId });
    const protocol = (this.options.secure ?? true) ? "wss" : "ws";

    const headers = {
      authorization: `Bearer ${this.options.apiKey}`,
      ...(this.options.agent
        ? {
            "user-agent": this.options.agent,
          }
        : {}),
    };

    const hostname = this.options.hostname ?? "noralink.eu";
    const ws = new WebSocket(`${protocol}://${hostname}/api/tunnel?${qs}`, {
      headers,
      followRedirects: true,
      // don't hang forever in "connecting" if the server accepts TCP but never answers the upgrade
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });

    // Detect half-open connections (e.g. internet/router outage where the server's FIN/RST is lost).
    // Without this the client stays "connected" forever on a dead socket, since it never writes
    // anything unless the server sends a request first.
    let heartbeat: NodeJS.Timeout | undefined;
    let pongReceived = true;
    ws.on("pong", () => {
      pongReceived = true;
    });

    ws.on("open", () => {
      heartbeat = setInterval(() => {
        if (!pongReceived) {
          observer.error(new Error("heartbeat timeout, no pong from server"));
          ws.terminate();
          return;
        }
        pongReceived = false;
        ws.ping();
      }, HEARTBEAT_INTERVAL_MS);
      observer.next(ws);
    });
    ws.on("error", (err) => {
      observer.error(err);
    });
    ws.on("close", () => observer.complete());

    return () => {
      clearInterval(heartbeat);
      ws.close();
    };
  }).pipe(share({ connector: () => new ReplaySubject(1) }));

  private data$ = this.server$.pipe(
    switchMap(
      (ws) =>
        new Observable<Buffer>((observer) => {
          const handler = (msg: Buffer) => {
            Buffer.isBuffer(msg) && observer.next(msg);
          };
          const errorHandler = (err: any) => observer.error(err);
          const closeHandler = (code: number, reason: Buffer) => {
            observer.error(new Error(`${code} - ${reason.toString()}`));
          };

          ws.on("message", handler);
          ws.once("error", errorHandler);
          ws.once("close", closeHandler);
          return () => {
            ws.off("message", handler);
            ws.off("error", errorHandler);
            ws.off("close", closeHandler);
            ws.close();
          };
        }),
    ),
    map((v) => {
      if (v.length < 18) {
        return null;
      }

      let offset = 0;

      const version = v.readUInt8(offset++);
      if (version !== 1) {
        return null;
      }

      const id = v.subarray(offset, offset + 16);
      offset += 16;
      const typeLength = v.readUint8(offset++);
      const type = v.subarray(offset, offset + typeLength).toString();
      offset += typeLength;
      const msg = v.subarray(offset);

      return {
        id,
        type,
        msg,
      };
    }),
    filter((v) => !!v),
    share(),
  );

  private readonly connectToServer$ = merge(
    this.server$.pipe(
      //wait a bit before deeming `connected`. Server might close the connection for various reasons.
      delay(500),
      tap(() => {
        this.retryCount = 1;
      }),
      map((_) => "connected" as const),
    ),
    this.data$.pipe(
      mergeMap(({ id, msg, type }) => {
        switch (type) {
          case "http":
          case "ws":
            return this.httpRequest({
              type,
              options: JSON.parse(msg.toString()),
              data$: this.getStreamData(id),
              send: (type, msg) => this.send(id, type, msg),
            });

          case "go-idle":
            const { db, dbKey, apiKey, token } = JSON.parse(msg.toString());
            this.idle$.next({ db, dbKey, apiKey, token });
            break;
        }
        return EMPTY;
      }),
    ),
  ).pipe(
    startWith("connecting" as const),
    catchError((err) =>
      concat(
        of("disconnected" as const),
        throwError(() => err),
      ),
    ),
    retry({
      delay: (err) => {
        const delaySeconds = Math.round(
          Math.min(600, Math.pow(1.8, this.retryCount - 1)),
        );
        this.options.logger?.error(
          `[nora-link] connection error ${this.retryCount}: ${err}`,
        );
        this.options.logger?.info(
          `[nora-link] retrying in ${delaySeconds} sec`,
        );
        this.retryCount++;
        return timer(delaySeconds * 1000);
      },
    }),
    share(),
  );

  readonly idle$ = new BehaviorSubject<null | {
    db: string;
    dbKey: string;
    apiKey: string;
    token: string;
  }>(null);

  readonly handle$: Observable<
    "connected" | "connecting" | "disconnected" | "idle"
  > = this.idle$.pipe(
    switchMap((idle) =>
      idle
        ? goIdleAndWaitForSignal({
            ...idle,
            subdomains: this.options.tunnels.map((t) => t.subdomain),
            goOutOfIdle: () => this.idle$.next(null),
            logger: this.options.logger,
          })
        : this.connectToServer$,
    ),
  );

  private send(id: Buffer, type: string, msg?: Buffer) {
    return this.server$.pipe(
      first(),
      switchMap((ws) => {
        const typeBuffer = Buffer.from(type);
        let offset = 0;
        const all = Buffer.alloc(18 + typeBuffer.length + (msg?.length ?? 0));
        offset = all.writeUint8(1, offset);
        offset += id.copy(all, offset, 0, 16);
        offset = all.writeUint8(typeBuffer.length, offset);
        offset += typeBuffer.copy(all, offset);
        msg?.copy(all, offset);
        return new Observable<never>((observer) => {
          ws.send(all, (err) => {
            if (err) observer.error(err);
            else observer.complete();
          });
        });
      }),
    );
  }

  private getStreamData(id: Buffer) {
    return this.data$.pipe(
      filter((m) => m.id.equals(id)),
      map(({ id, ...rest }) => rest),
    );
  }

  private httpRequest({
    type,
    options,
    data$,
    send,
  }: {
    type: "ws" | "http";
    options: {
      url: string;
      subdomain: string;
      method: string;
      headers: OutgoingHttpHeaders;
    };
    data$: ReturnType<Client["getStreamData"]>;
    send: (type: string, msg?: Buffer) => Observable<never>;
  }) {
    const { url, subdomain, method, headers } = options;
    // ws only: whether the browser already got the upgrade response (decides how to fail)
    let wsHeadSent = false;

    return new Observable<never>((reqObserver) => {
      this.options.logger?.trace(`[nora-link] START ${type} ${method} ${url}`);

      const tunnel = this.options.tunnels.find(
        (v) => v.subdomain === subdomain,
      );
      if (!tunnel) {
        throw new Error(`subdomain ${subdomain} not registered`);
      }

      const { protocol, hostname, port, pathname } = new URL(tunnel.url);

      if (tunnel.removeHostHeader ?? true) {
        delete headers["host"];
      }

      const isHttps = protocol === "https:";
      const req = (isHttps ? httpsRequest : httpRequest)({
        host: hostname,
        port: port,
        path: pathname === "/" ? url : `${pathname}${url}`,
        method,
        headers,
        ...(isHttps ? { rejectUnauthorized: tunnel.rejectUnauthorized } : {}),
      });

      req.on("error", (err) => reqObserver.error(err));

      // The server never tells us when the browser goes away, so bound how long a request can
      // wait for the local service to answer, and how long an established stream can sit idle.
      let responded = false;
      let responseComplete = false;
      let upgradedSocket: Socket | undefined;
      let lastActivity = Date.now();
      const touch = () => {
        lastActivity = Date.now();
      };
      const watchdog = setInterval(() => {
        const idleMs = Date.now() - lastActivity;
        if (!responded && idleMs > RESPONSE_TIMEOUT_MS) {
          reqObserver.error(
            new Error(
              `no response from ${tunnel.url} within ${RESPONSE_TIMEOUT_MS / 1000}s`,
            ),
          );
        } else if (responded && idleMs > STREAM_IDLE_TIMEOUT_MS) {
          reqObserver.error(
            new Error(
              `stream idle for more than ${STREAM_IDLE_TIMEOUT_MS / 1000}s`,
            ),
          );
        }
      }, WATCHDOG_INTERVAL_MS);

      let handle$: Observable<never>;

      if (type === "ws") {
        req.flushHeaders();

        const upgradeOrResponse$ = new Observable<
          | { kind: "upgrade"; res: IncomingMessage; socket: Socket }
          | { kind: "response"; res: IncomingMessage }
        >((observer) => {
          const upgradeHandler = (res: IncomingMessage, socket: Socket) => {
            observer.next({ kind: "upgrade", res, socket });
            observer.complete();
          };
          // the local service refused the upgrade (404, 401, ...)
          const responseHandler = (res: IncomingMessage) => {
            observer.next({ kind: "response", res });
            observer.complete();
          };
          req.once("upgrade", upgradeHandler);
          req.once("response", responseHandler);
          return () => {
            req.off("upgrade", upgradeHandler);
            req.off("response", responseHandler);
          };
        });

        handle$ = upgradeOrResponse$.pipe(
          concatMap((v) => {
            responded = true;
            touch();

            if (v.kind === "response") {
              const { res } = v;
              res.on("error", () => {});
              res.resume();
              wsHeadSent = true;
              return concat(
                send(
                  MessageTypes.DATA,
                  Buffer.from(
                    `HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
                  ),
                ),
                send(MessageTypes.END),
              );
            }

            const { res, socket } = v;
            upgradedSocket = socket;

            const tx$ = new Observable<Observable<void>>((observer) => {
              const head = [
                `HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage}`,
                ...Object.entries(res.headers).map(([k, v]) => `${k}: ${v}`),
                "",
                "",
              ].join("\r\n");
              wsHeadSent = true;
              observer.next(send(MessageTypes.DATA, Buffer.from(head)));

              socket.on("data", (data) => {
                touch();
                observer.next(send(MessageTypes.DATA, Buffer.from(data)));
              });

              // `close` also covers the local service dropping the connection without a FIN
              socket.once("close", () => {
                observer.next(send(MessageTypes.END));
                observer.complete();
              });

              // `on`, not `once`: a late error after teardown must not become an uncaught exception
              socket.on("error", (err) => {
                observer.error(err);
              });
            }).pipe(
              concatMap((obs) => obs),
              ignoreElements(),
            );

            const rx$ = data$.pipe(
              concatMap(
                ({ type, msg }) =>
                  new Observable<number>((observer) => {
                    touch();
                    switch (type) {
                      case MessageTypes.DATA:
                        socket.write(msg, (err) => {
                          err ? observer.error(err) : observer.complete();
                        });
                        break;

                      case MessageTypes.END:
                        socket.end(() => observer.next(1));
                        break;

                      default:
                        observer.complete();
                        break;
                    }
                  }),
              ),
              takeWhile((_) => false),
              ignoreElements(),
            );

            // done as soon as either side ends; tx$ completes only after END was sent
            return merge(
              tx$.pipe(endWith(STREAM_DONE)),
              rx$.pipe(endWith(STREAM_DONE)),
            ).pipe(
              takeWhile((v) => v !== STREAM_DONE),
              ignoreElements(),
            );
          }),
        );
      } else {
        const response$ = new Observable<IncomingMessage>((observer) => {
          const handler = (res: IncomingMessage) => {
            observer.next(res);
            observer.complete();
          };
          req.once("response", handler);
          return () => req.off("response", handler);
        }).pipe(
          concatMap(
            (res) =>
              new Observable<Observable<void>>((observer) => {
                responded = true;
                touch();

                const head$ = send(
                  MessageTypes.HEAD,
                  Buffer.from(
                    JSON.stringify({
                      statusCode: res.statusCode,
                      headers: res.headers,
                    }),
                  ),
                );
                observer.next(head$);

                const dataHandler = (data: Buffer) => {
                  touch();
                  observer.next(send(MessageTypes.DATA, data));
                };
                res.on("data", dataHandler);

                res.once("end", () => {
                  responseComplete = true;
                  observer.next(send(MessageTypes.END));
                  observer.complete();
                });

                res.on("error", (err) => {
                  observer.error(err);
                });

                return () => res.off("data", dataHandler);
              }),
          ),
          concatMap((o) => o),
          ignoreElements(),
        );

        const rx$ = data$.pipe(
          concatMap(
            ({ type, msg }) =>
              new Observable<number>((observer) => {
                touch();
                switch (type) {
                  case MessageTypes.DATA:
                    req.write(msg, (err) => {
                      err ? observer.error(err) : observer.complete();
                    });
                    break;

                  case MessageTypes.END:
                    req.end(() => observer.next(1));
                    break;

                  default:
                    observer.complete();
                    break;
                }
              }),
          ),
          takeWhile((_) => false),
          ignoreElements(),
        );

        // done once the whole response was sent back, even if the request body never got an END
        handle$ = merge(response$.pipe(endWith(STREAM_DONE)), rx$).pipe(
          takeWhile((v) => v !== STREAM_DONE),
          ignoreElements(),
        );
      }

      const subscription = handle$
        .pipe(
          // not sent by the server yet, but honour it if it ever is
          takeUntil(data$.pipe(filter((m) => m.type === MessageTypes.CLOSE))),
        )
        .subscribe(reqObserver);

      return () => {
        clearInterval(watchdog);
        subscription.unsubscribe();
        upgradedSocket?.destroy();
        // keep the socket for keep-alive reuse only if the exchange finished cleanly
        if (type === "ws" || !responseComplete || !req.writableEnded) {
          req.destroy();
        }
      };
    }).pipe(
      catchError((err) => {
        this.options.logger?.warn(`[nora-link] error handling request: ${err}`);
        if (type === "ws") {
          // the server ignores err-502 on ws streams, it only understands raw data + end
          return concat(
            wsHeadSent
              ? EMPTY
              : send(
                  MessageTypes.DATA,
                  Buffer.from(
                    "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                  ),
                ),
            send(MessageTypes.END),
          );
        }
        return send(MessageTypes.BADGATEWAY);
      }),
      finalize(() => {
        this.options.logger?.trace(`[nora-link] DONE ${type} ${method} ${url}`);
      }),
    );
  }
}
