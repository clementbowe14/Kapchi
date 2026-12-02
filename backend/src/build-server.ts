import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import sensible from "@fastify/sensible";
import type { FastifyInstance } from "fastify";
import { config } from "./config/index.js";
import { closeDatabasePool } from "./database/index.js";
import adminAnalyticsPlugin from "./modules/admin-analytics/plugin.js";
import adminAssetsPlugin from "./modules/admin-assets/plugin.js";
import adminBoundaryPlugin from "./modules/admin-auth/boundary.js";
import adminInventoryPlugin from "./modules/admin-inventory/plugin.js";
import adminMessagingPlugin from "./modules/admin-messaging/plugin.js";
import adminOrdersPlugin from "./modules/admin-orders/plugin.js";
import { authPlugin } from "./modules/auth/index.js";
import assetsPlugin from "./modules/assets/plugin.js";
import cartPlugin from "./modules/cart/plugin.js";
import healthPlugin from "./modules/health/plugin.js";
import listingsPlugin from "./modules/listings/plugin.js";
import ordersPlugin from "./modules/orders/plugin.js";
import operationsPlugin from "./modules/operations/plugin.js";
import paymentsPlugin from "./modules/payments/plugin.js";
import refundsPlugin from "./modules/refunds/plugin.js";
import shippingPlugin from "./modules/shipping/plugin.js";
import usersPlugin from "./modules/users/plugin.js";
import { registerErrorHandler } from "./plugins/error-handler.js";
import postgresPlugin from "./plugins/postgres.js";
import redisPlugin from "./plugins/redis.js";
import originSecurityPlugin, { isAllowedBrowserOrigin } from "./plugins/origin-security.js";
import requestObservabilityPlugin from "./plugins/request-observability.js";

export function registerServerPlugins(app: FastifyInstance) {
  app.register(requestObservabilityPlugin);

  app.register(cors, {
    credentials: true,
    origin(origin, callback) {
      callback(null, isAllowedBrowserOrigin(origin, config.app.allowedOrigins) && Boolean(origin));
    }
  });

  app.register(originSecurityPlugin);

  app.register(helmet);
  app.register(sensible);
  app.register(cookie);
  app.register(postgresPlugin);
  app.register(redisPlugin);

  app.addHook("onClose", async () => {
    await closeDatabasePool();
  });

  app.register(authPlugin);
  app.register(adminBoundaryPlugin);
  app.register(healthPlugin);
  app.register(operationsPlugin);

  app.register(adminAnalyticsPlugin, { prefix: "/admin/analytics" });
  app.register(adminAssetsPlugin, { prefix: "/admin/orders" });
  app.register(adminInventoryPlugin, { prefix: "/admin/inventory" });
  app.register(adminMessagingPlugin);
  app.register(adminOrdersPlugin, { prefix: "/admin/orders" });
  app.register(assetsPlugin, { prefix: "/assets" });
  app.register(usersPlugin, { prefix: "/users" });
  app.register(listingsPlugin, { prefix: "/listings" });
  app.register(cartPlugin, { prefix: "/cart" });
  app.register(ordersPlugin);
  app.register(paymentsPlugin, { prefix: "/payments" });
  app.register(refundsPlugin, { prefix: "/admin" });
  app.register(shippingPlugin, { prefix: "/admin" });

  registerErrorHandler(app);
}
