import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadBackendEnvironment } from "../config/load-environment.js";

loadBackendEnvironment();

const integrationDescribe =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

integrationDescribe("checkout replays with a restricted database role", () => {
  let pool: Pool;

  beforeAll(async () => {
    const { createDatabasePool } = await import("./client.js");
    pool = createDatabasePool();
    const database = await pool.query<{ name: string }>("select current_database() as name");
    if (process.env.NODE_ENV !== "test" || !/(?:^|_)test(?:_|$)/.test(database.rows[0]?.name ?? "")) {
      throw new Error("Checkout permissions tests require a disposable test database");
    }
  });

  afterAll(async () => { await pool?.end(); });

  async function withRestrictedRole(
    table: "cart_add_idempotency_keys" | "transactional_notification_intents",
    seed: (client: PoolClient) => Promise<unknown>,
    exercise: (client: PoolClient) => Promise<void>,
  ) {
    const client = await pool.connect();
    // A generated identifier makes role setup safe across concurrent test runs.
    const role = `checkout_replay_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("begin isolation level read committed");
      await seed(client);
      await client.query(`create role ${role} nologin`);
      await client.query(`grant usage on schema public to ${role}`);
      await client.query(`grant select, insert on public.${table} to ${role}`);
      if (table === "cart_add_idempotency_keys") {
        await client.query(`grant select, update (revision) on public.carts to ${role}`);
      }
      await client.query(`set local role ${role}`);
      const permissions = await client.query(`
        select current_user as role,
               has_table_privilege($1, 'SELECT') as can_read,
               has_table_privilege($1, 'INSERT') as can_insert,
               has_any_column_privilege($1, 'UPDATE') as can_update
      `, [`public.${table}`]);
      expect(permissions.rows).toEqual([{ role, can_read: true, can_insert: true, can_update: false }]);
      await exercise(client);
    } finally {
      try {
        await client.query("rollback");
      } finally {
        client.release();
      }
    }
  }

  it("replays cart adds under a parent lock without UPDATE on replay keys", async () => {
    const { CartRepository } = await import("../modules/cart/repository.js");
    const repo = new CartRepository(pool);
    const cartId = randomUUID();
    const itemId = randomUUID();
    const key = "replay-key";
    const fingerprint = "1".repeat(64);
    const guestHash = "2".repeat(64);

    await withRestrictedRole("cart_add_idempotency_keys", (client) => client.query(`
      insert into carts (id, guest_token_hash, status, currency, expires_at)
      values ($1, $2, 'active', 'usd', now() + interval '1 hour')
    `, [cartId, guestHash]), async (client) => {
      const cart = await repo.lockGuestCart(client, { cartId, sessionId: guestHash });
      expect(cart.id).toBe(cartId);
      await expect(repo.loadAddIdempotency(client, cartId, key)).resolves.toBeNull();
      await repo.recordAddIdempotency(client, cartId, key, fingerprint, itemId);
      await expect(repo.loadAddIdempotency(client, cartId, key)).resolves.toEqual({
        cart_item_id: itemId, request_fingerprint: fingerprint
      });
    });
  });

  it("reads the existing confirmation and still rejects a conflicting replay", async () => {
    const { ensureTransactionalNotificationIntent, NotificationIdempotencyConflictError } =
      await import("../modules/transactional-notifications/producer.js");
    const orderId = randomUUID();
    const orderNumber = `REPLAY-${orderId}`;
    const input = {
      idempotencyKey: `checkout-replay:${orderId}`,
      kind: "order.confirmed" as const,
      orderId,
      payload: { publicOrderNumber: orderNumber, lookupUrl: "https://shop.kapchi.test/orders" },
      recipient: { address: "customer@example.test", channel: "email" as const, failureCode: null },
      sourceId: orderId,
      sourceType: "order",
    };

    await withRestrictedRole("transactional_notification_intents", (client) => client.query(`
      insert into orders (
        id, public_order_number, status, payment_status, fulfillment_status,
        customer_email, preferred_contact_method, subtotal_cents, total_cents, currency, paid_at
      ) values ($1, $2, 'paid', 'paid', 'not_started', 'customer@example.test', 'email', 5000, 5000, 'usd', now())
    `, [orderId, orderNumber]), async (client) => {
      const original = await ensureTransactionalNotificationIntent(client, input);
      expect(original.created).toBe(true);
      await expect(ensureTransactionalNotificationIntent(client, input)).resolves.toEqual({
        created: false, id: original.id
      });
      await expect(ensureTransactionalNotificationIntent(client, {
        ...input, payload: { ...input.payload, publicOrderNumber: "OTHER-ORDER" }
      })).rejects.toBeInstanceOf(NotificationIdempotencyConflictError);
      const surviving = await client.query(`
        select id from transactional_notification_intents where idempotency_key = $1
      `, [input.idempotencyKey]);
      expect(surviving.rows).toEqual([{ id: original.id }]);
    });
  });
});
