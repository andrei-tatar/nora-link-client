#!/usr/bin/env node

import { program } from "commander";
import { Client, ClientConnectionOptions } from "./client";
import { createConsoleLogger, LOG_LEVEL, LogLevel } from "./logger";

const { name, version } = require("../package.json");

const TRUST_HTTPS_CERT_PREFIX = "trust!";

program
  .name(name)
  .version(version, "-v, --version")
  .usage("[OPTIONS]...")
  .showHelpAfterError()
  .option("-d, --debug", "output extra debugging", false)
  .option("-n, --non-secure", "don't use secure connection", false)
  .option("-h, --host <hostname>", "Server host name")
  .option<LogLevel>(
    "-l, --log <log-level>",
    `min log level to display. Options: ${LOG_LEVEL.join(",")}`,
    (value, previous) => {
      const v = value?.toLowerCase() as LogLevel;
      if (LOG_LEVEL.includes(v)) {
        return v;
      }
      return previous;
    },
    "info",
  )
  .requiredOption(
    "-f, --forward <subdomain|label|url...>",
    "Tunnel subdomain to local url. Label is optional",
  )
  .requiredOption("-k, --key <api-key>", "Api Key")
  .addHelpText(
    "afterAll",
    'To tunnel a local port to the subdomain `test`, you can use `-f "test|localhost:3000"`',
  )
  .addHelpText(
    "afterAll",
    'To tunnel an ip to the subdomain `test`, you can use `-f "test|192.168.1.130"`',
  )
  .addHelpText(
    "afterAll",
    'To tunnel a local hostname to the subdomain `test` with label `My App`, you can use `-f "test|My App|local-host.local"`',
  )
  .addHelpText(
    "afterAll",
    'To tunnel an https url with a self-signed/invalid certificate, prefix the url with `trust!`, e.g. `-f "test|trust!https://localhost:3000"`',
  )
  .parse();

const options = program.opts();

let tunnels: ClientConnectionOptions["tunnels"] = [];
if (Array.isArray(options.forward)) {
  tunnels = options.forward
    .filter((v): v is string => typeof v === "string")
    .map((v) => {
      const [subdomain, labelOrUrl, urlPart] = v.split("|");

      const label = urlPart ? labelOrUrl : subdomain;
      let url = urlPart ?? labelOrUrl;

      let rejectUnauthorized: boolean | undefined;
      if (url.startsWith(`${TRUST_HTTPS_CERT_PREFIX}https://`)) {
        rejectUnauthorized = false;
        url = url.replace(TRUST_HTTPS_CERT_PREFIX, "");
      }

      const urlHasProtocol = /^https?:\/\//.test(url);
      if (!urlHasProtocol) {
        //if missing protocol, assume http
        url = `http://${url}`;
      }

      return { subdomain, url, label, rejectUnauthorized };
    });
}

if (!tunnels.length) {
  console.info("no valid tunnels specified");
  process.exit(1);
} else {
  const logger = createConsoleLogger(options.log);
  logger.info(`[nora-link] ${name} v${version}`);
  new Client({
    hostname: options.host,
    secure: !options.nonSecure,
    tunnels,
    apiKey: options.key,
    logger,
  }).handle$.subscribe((status) => {
    logger.info(`[nora-link] ${status}`);
  });
}
