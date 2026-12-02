import Fastify, { LogController } from "fastify";
import type { IncomingMessage, ServerResponse } from "node:http";
import { registerServerPlugins } from "./build-server.js";
import { config } from "./config/index.js";
import { createLoggerOptions } from "./observability/logger.js";
import { safeErrorDetails } from "./observability/safe-error.js";
import { generateRequestId } from "./plugins/request-observability.js";

const server = Fastify({
  genReqId: generateRequestId,
  logger: createLoggerOptions(config.app.logLevel),
  logController: new LogController({
    disableRequestLogging: true,
    requestIdLogLabel: "requestId"
  })
});
registerServerPlugins(server);

export default async function handler(request: IncomingMessage, response: ServerResponse) {
  try {
    await server.ready();
  } catch (error) {
    server.log.error(safeErrorDetails(error), "Failed to initialize the Kapchi request handler");
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ error: "SERVICE_UNAVAILABLE" }));
    return;
  }
  server.server.emit("request", request, response);
}

if (process.env.VERCEL !== "1") {
  void server.listen({ host: config.app.host, port: config.app.port })
    .then(() => {
      server.log.info({ host: config.app.host, port: config.app.port }, "Kapchi backend listening");
    })
    .catch((error: unknown) => {
      server.log.error(safeErrorDetails(error), "Failed to start Kapchi backend");
      process.exit(1);
    });
}
