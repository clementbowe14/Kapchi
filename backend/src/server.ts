import Fastify, { LogController } from "fastify";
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

try {
  await registerServerPlugins(server);
  await server.listen({
    host: config.app.host,
    port: config.app.port
  });

  server.log.info(
    {
      host: config.app.host,
      port: config.app.port
    },
    "Kapchi backend listening",
  );
} catch (error) {
  server.log.error(safeErrorDetails(error), "Failed to start Kapchi backend");
  process.exit(1);
}
