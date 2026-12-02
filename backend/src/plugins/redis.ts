import fp from "fastify-plugin";
import { createClient } from "redis";
import type { FastifyPluginAsync } from "fastify";
import type { RedisClientType } from "redis";
import { config } from "../config/index.js";
import { safeErrorDetails } from "../observability/safe-error.js";

declare module "fastify" {
  interface FastifyInstance {
    redis: RedisClientType;
  }
}

const redisPlugin: FastifyPluginAsync = async (fastify) => {
  const url = new URL(config.cache.redisUrl);
  const redis = createClient({
    url: url.href,
    socket: {
      connectTimeout: 2000,
      ...(url.protocol === "rediss:" ? { tls: true as const, servername: url.hostname } : {})
    }
  });

  redis.on("error", (error) => {
    fastify.log.error(
      { cacheError: safeErrorDetails(error) },
      "Redis client error",
    );
  });

  fastify.log.info("Connecting to Redis");
  const startupTimeout = setTimeout(() => {
    if (redis.isOpen && !redis.isReady) {
      fastify.log.error("Redis startup connection timed out");
      redis.destroy();
    }
  }, 4500);
  try {
    await redis.connect();
    if (!redis.isReady) throw new Error("Redis did not become ready during startup");
    fastify.log.info("Redis connected");
  } finally {
    clearTimeout(startupTimeout);
  }

  fastify.decorate("redis", redis);

  fastify.addHook("onClose", async () => {
    await redis.quit();
  });
};

export default fp(redisPlugin, {
  name: "redis-plugin"
});
