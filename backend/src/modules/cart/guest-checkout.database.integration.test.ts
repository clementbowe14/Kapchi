import { createHash, randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { RedisClientType } from "redis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBackendEnvironment } from "../../config/load-environment.js";

const verifyClerkToken = vi.hoisted(() => vi.fn());
vi.mock("../auth/jwt.js", () => ({ verifyClerkToken }));
loadBackendEnvironment();

const integrationDescribe =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

integrationDescribe("guest checkout cart routes against PostgreSQL", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let getGuestCartReadContext: typeof import("./guest-session.js").getGuestCartReadContext;
  const cache = {
    get: vi.fn<(key: string) => Promise<string | null>>(),
    setEx: vi.fn(),
    del: vi.fn(),
  };
  const cartIds: string[] = [];
  const listingId = randomUUID();
  const customizationId = randomUUID();
  const variantId = randomUUID();
  const authSubject = `checkout_claim_${randomUUID()}`;
  const mutation = {
    listingId,
    listingCustomizationSetId: customizationId,
    listingPriceVariantId: variantId,
    priorityCode: "standard",
    quantity: 1,
  };
  const auth = { authorization: "Bearer verified-token" };

  beforeAll(async () => {
    const [
      { createDatabasePool },
      { authPlugin },
      { default: cartPlugin },
      guestSession,
    ] = await Promise.all([
      import("../../database/client.js"),
      import("../auth/index.js"),
      import("./plugin.js"),
      import("./guest-session.js"),
    ]);
    getGuestCartReadContext = guestSession.getGuestCartReadContext;
    pool = createDatabasePool();
    const database = await pool.query<{ name: string }>("select current_database() as name");
    if (process.env.NODE_ENV !== "test" || !/(?:^|_)test(?:_|$)/.test(database.rows[0]?.name ?? "")) {
      throw new Error("Guest checkout cart tests require a disposable test database");
    }
    app = fastify();
    await app.register(cookie);
    await app.register(authPlugin);
    app.decorate("pg", pool);
    app.decorate("redis", cache as unknown as RedisClientType);
    await app.register(cartPlugin, { prefix: "/cart" });
    await app.ready();
  });

  beforeEach(() => {
    cache.get.mockReset().mockResolvedValue(null);
    cache.setEx.mockClear();
    cache.del.mockClear();
    verifyClerkToken.mockResolvedValue({
      claims: {},
      permissions: [],
      roles: [],
      sessionId: "account-session",
      token: "verified-token",
      userId: authSubject,
    });
  });

  afterEach(async () => {
    if (!app) return;
    const ids = cartIds.splice(0);
    await pool.query("delete from orders where cart_id = any($1::uuid[])", [ids]);
    await pool.query("delete from carts where id = any($1::uuid[])", [ids]);
    await pool.query("delete from listings where id = $1", [listingId]);
    await pool.query(
      "delete from customers where user_id in (select id from users where auth_subject = $1)",
      [authSubject],
    );
    await pool.query("delete from users where auth_subject = $1", [authSubject]);
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  const digest = (sessionId: string) =>
    createHash("sha256").update(sessionId).digest("hex");
  const newSession = () => `integration_${randomUUID()}`;
  const cookies = (sessionId: string) => ({ session_id: sessionId });
  const readContext = (sessionId: string) => getGuestCartReadContext({
    cookies: cookies(sessionId),
    server: app,
  } as unknown as FastifyRequest);

  async function seedCart(sessionId: string, status: "active" | "checkout_started") {
    const cartId = randomUUID();
    await pool.query(
      `insert into carts (id, guest_token_hash, status, expires_at)
       values ($1, $2, $3, now() + interval '1 hour')`,
      [cartId, digest(sessionId), status],
    );
    cartIds.push(cartId);
    return cartId;
  }

  async function seedOrder(cartId: string, payment: string) {
    const id = randomUUID();
    await pool.query(
      `insert into orders (id, public_order_number, cart_id, status, payment_status, paid_at)
       values ($1, $2, $3,
         case when $4::payment_status in ('unpaid', 'checkout_started', 'failed')
           then 'pending_payment'::order_status else 'paid'::order_status end,
         $4, case when $4 = 'paid' then now() end)`,
      [id, `CART-${id}`, cartId, payment],
    );
    return id;
  }

  async function seedListing() {
    await pool.query(
      `with listing as (
         insert into listings (id, slug, title, status, base_price_cents)
         values ($1, $1::uuid::text, 'Resume cart test item', 'active', 1800) returning id
       ), customization as (
         insert into listing_customization_sets (id, listing_id, customization_set_id)
         select $2, listing.id, cs.id from listing cross join customization_sets cs
         where cs.kind = 'blank' returning id, listing_id
       )
       insert into listing_price_variants (
         id, listing_id, listing_customization_set_id, variant_key, unit_amount_cents,
         stripe_product_id, stripe_price_id
       )
       select $3, listing_id, id, 'blank', 1800, 'prod_' || $3::uuid, 'price_' || $3::uuid
       from customization`,
      [listingId, customizationId, variantId],
    );
    await pool.query(
      `insert into listing_production_estimate_rules (
         listing_id, listing_customization_set_id, priority_code, label,
         minimum_business_days, maximum_business_days, revision
       ) values ($1, $2, 'standard', 'Standard', 2, 4, 1)`,
      [listingId, customizationId],
    );
  }

  it("reads the pending items and summary without replacing the cookie or exposing them to another cookie", async () => {
    const sessionId = newSession();
    const cartId = await seedCart(sessionId, "checkout_started");
    await seedOrder(cartId, "failed");
    await seedListing();
    const { rows: [item] } = await pool.query<{ id: string }>(
      `insert into cart_items (
         cart_id, listing_id, listing_customization_set_id, listing_price_variant_id,
         quantity, unit_amount_cents
       ) values ($1, $2, $3, $4, 2, 1800) returning id`,
      [cartId, listingId, customizationId, variantId],
    );
    await pool.query("update carts set revision = 7, subtotal_cents = 3600 where id = $1", [cartId]);

    const view = await app.inject({ url: "/cart", cookies: cookies(sessionId) });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({
      cartId,
      checkoutPending: true,
      items: [{ cartItemId: item.id, quantity: 2, unitAmountCents: 1800 }],
      lineItemCount: 1,
      revision: 7,
      subtotalCents: 3600,
      totalQuantity: 2,
    });
    expect(view.json()).not.toHaveProperty("checkoutStarted");

    const summary = await app.inject({ url: "/cart/summary", cookies: cookies(sessionId) });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toEqual({ cartId, lineItemCount: 1, revision: 7, totalQuantity: 2 });
    for (const response of [view, summary]) {
      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(response.headers["cache-control"]).toBe("private, no-store");
    }
    expect(cache.get).not.toHaveBeenCalled();

    for (const [method, url, headers, payload, status] of [
      ["POST", "/cart/items", {}, mutation, 409],
      ["POST", "/cart/claim", auth, undefined, 409],
      ["PATCH", `/cart/items/${item.id}`, {}, mutation, 404],
      ["DELETE", `/cart/items/${item.id}`, {}, undefined, 404],
    ] as const) {
      const response = await app.inject({ method, url, headers, payload, cookies: cookies(sessionId) });
      expect(response.statusCode, `${method} ${url}`).toBe(status);
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    expect(cache.setEx).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
    const durable = await pool.query("select id from carts where guest_token_hash = $1", [digest(sessionId)]);
    expect(durable.rows).toEqual([{ id: cartId }]);

    const foreignSession = newSession();
    cache.get.mockClear();
    cache.get.mockResolvedValue(JSON.stringify({ cartId, createdAt: new Date().toISOString() }));
    await expect(readContext(foreignSession)).resolves.toBeNull();
    const foreignSummary = await app.inject({ url: "/cart/summary", cookies: cookies(foreignSession) });
    expect(foreignSummary.json()).toEqual({ lineItemCount: 0, revision: 0, totalQuantity: 0 });
    expect(foreignSummary.headers["set-cookie"]).toBeUndefined();
    const foreignView = await app.inject({ url: "/cart", cookies: cookies(foreignSession) });
    expect(foreignView.statusCode).toBe(200);
    const body = foreignView.json<{ cartId: string; items: unknown[] }>();
    if (body.cartId !== cartId) cartIds.push(body.cartId);
    expect(body.cartId).not.toBe(cartId);
    expect(body.items).toEqual([]);
    expect(body).not.toHaveProperty("checkoutPending");
    expect(foreignView.headers["set-cookie"]).toContain("session_id=");
    expect(cache.get).not.toHaveBeenCalled();
  });

  it("prioritizes a live active cart, then fails closed for ineligible checkout carts", async () => {
    const sessionId = newSession();
    const activeId = await seedCart(sessionId, "active");
    const cartId = await seedCart(sessionId, "checkout_started");
    await pool.query("update carts set created_at = now() + interval '1 minute' where id = $1", [cartId]);
    await expect(readContext(sessionId)).resolves.toEqual({
      cartId: activeId, sessionId, checkoutStarted: false, checkoutPending: false,
    });
    const active = await app.inject({ url: "/cart", cookies: cookies(sessionId) });
    expect(active.statusCode).toBe(200);
    expect(active.json().cartId).toBe(activeId);
    expect(active.json()).not.toHaveProperty("checkoutPending");
    expect(active.headers["set-cookie"]).toBeUndefined();
    const summary = await app.inject({ url: "/cart/summary", cookies: cookies(sessionId) });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().cartId).toBe(activeId);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.setEx).not.toHaveBeenCalled();
    await pool.query("update carts set expires_at = now() - interval '1 minute' where id = $1", [activeId]);
    cache.setEx.mockClear();

    async function expectUnavailable(checkoutPending: boolean) {
      await expect(readContext(sessionId)).resolves.toEqual({
        cartId, sessionId, checkoutStarted: true, checkoutPending,
      });
      for (const url of ["/cart", "/cart/summary"]) {
        const response = await app.inject({ url, cookies: cookies(sessionId) });
        expect(response.statusCode).toBe(404);
        expect(response.json()).toMatchObject({ error: "CART_NOT_FOUND" });
        expect(response.headers["set-cookie"]).toBeUndefined();
        expect(response.headers["cache-control"]).toBe("private, no-store");
      }
    }

    await expectUnavailable(false); // Checkout started but no qualifying order.
    const pending = await seedOrder(cartId, "unpaid");
    for (const status of ["paid", "partially_refunded", "refunded"]) {
      const settled = await seedOrder(cartId, status);
      await expectUnavailable(false);
      await pool.query("delete from orders where id = $1", [settled]);
    }
    await pool.query("update orders set payment_status = 'checkout_started' where id = $1", [pending]);
    await pool.query("update carts set expires_at = now() - interval '1 minute' where id = $1", [cartId]);
    await expectUnavailable(false); // An expired cart cannot be displayed or resumed.
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.setEx).not.toHaveBeenCalled();
    const durable = await pool.query("select id from carts where guest_token_hash = $1", [digest(sessionId)]);
    expect(durable.rows.map(({ id }) => id).sort()).toEqual([activeId, cartId].sort());
  });

  it.each(["paid", "partially_refunded", "refunded"])(
    "preserves a %s checkout cookie through reads and claim, then allows a fresh add",
    async (paymentStatus) => {
      const sessionId = newSession();
      const cartId = await seedCart(sessionId, "checkout_started");
      const orderId = await seedOrder(cartId, paymentStatus);
      const checkoutSessionId = `cs_test_${randomUUID().replaceAll("-", "")}`;
      await pool.query("update orders set stripe_checkout_session_id = $2 where id = $1", [
        orderId, checkoutSessionId,
      ]);
      const cancelledId = randomUUID();
      await pool.query(
        `insert into orders (id, public_order_number, cart_id, status, payment_status, cancelled_at)
         values ($1, $2, $3, 'cancelled', 'failed', now())`,
        [cancelledId, `CART-${cancelledId}`, cartId],
      );
      await seedListing();
      cache.get.mockResolvedValue(JSON.stringify({ cartId, createdAt: new Date().toISOString() }));

      for (const url of ["/cart", "/cart/summary"]) {
        const response = await app.inject({ url, cookies: cookies(sessionId) });
        expect(response.statusCode).toBe(404);
        expect(response.json()).toMatchObject({ error: "CART_NOT_FOUND" });
        expect(response.headers["set-cookie"]).toBeUndefined();
        expect(response.headers["cache-control"]).toBe("private, no-store");
      }

      const claim = await app.inject({
        method: "POST", url: "/cart/claim", headers: auth, cookies: cookies(sessionId),
      });
      expect(claim.statusCode).toBe(200);
      expect(claim.json()).toMatchObject({ items: [], revision: 0 });
      expect(claim.headers["set-cookie"]).toBeUndefined();
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.setEx).not.toHaveBeenCalled();
      expect(cache.del).not.toHaveBeenCalled();

      const add = await app.inject({
        method: "POST", url: "/cart/items", payload: mutation, cookies: cookies(sessionId),
      });
      const freshSession = /^session_id=([^;]+)/.exec(String(add.headers["set-cookie"]))?.[1];
      if (freshSession) {
        const fresh = await pool.query<{ id: string }>(
          "select id from carts where guest_token_hash = $1", [digest(freshSession)],
        );
        cartIds.push(...fresh.rows.map(({ id }) => id));
      }
      expect(add.statusCode, add.body).toBe(201);
      expect(freshSession).toBeDefined();
      expect(freshSession).not.toBe(sessionId);
      expect(add.json().cartId).not.toBe(cartId);
      expect(add.json()).toMatchObject({ lineItemCount: 1, subtotalCents: 1800 });
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.setEx).toHaveBeenCalledOnce();

      const original = await pool.query(
        `select c.id, c.status, o.id as order_id, o.payment_status, o.stripe_checkout_session_id
         from carts c join orders o on o.cart_id = c.id where c.guest_token_hash = $1`,
        [digest(sessionId)],
      );
      expect(original.rows).toHaveLength(2);
      expect(original.rows).toEqual(expect.arrayContaining([
        {
          id: cartId, status: "checkout_started", order_id: orderId,
          payment_status: paymentStatus, stripe_checkout_session_id: checkoutSessionId,
        },
        {
          id: cartId, status: "checkout_started", order_id: cancelledId,
          payment_status: "failed", stripe_checkout_session_id: null,
        }
      ]));
    },
  );

  it("blocks add and claim if any older checkout for the cookie is unresolved", async () => {
    const sessionId = newSession();
    const unresolvedId = await seedCart(sessionId, "checkout_started");
    const settledId = await seedCart(sessionId, "checkout_started");
    await seedOrder(settledId, "paid");
    await pool.query("update carts set created_at = now() + interval '1 minute' where id = $1", [settledId]);

    async function expectMutationsBlocked() {
      const add = await app.inject({
        method: "POST", url: "/cart/items", payload: mutation, cookies: cookies(sessionId),
      });
      const claim = await app.inject({
        method: "POST", url: "/cart/claim", headers: auth, cookies: cookies(sessionId),
      });
      for (const response of [add, claim]) {
        expect(response.statusCode).toBe(409);
        expect(response.headers["set-cookie"]).toBeUndefined();
      }
    }

    await expectMutationsBlocked(); // A legacy checkout with no order is ambiguous.
    await seedOrder(unresolvedId, "failed");
    await expect(readContext(sessionId)).resolves.toMatchObject({
      cartId: unresolvedId, checkoutStarted: true, checkoutPending: true,
    });
    const pendingCart = await app.inject({ url: "/cart", cookies: cookies(sessionId) });
    expect(pendingCart.statusCode).toBe(200);
    expect(pendingCart.json()).toMatchObject({ cartId: unresolvedId, checkoutPending: true });
    expect(pendingCart.headers["set-cookie"]).toBeUndefined();
    await seedCart(sessionId, "active");
    await expectMutationsBlocked(); // A live active cart does not mask an unresolved history.
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.setEx).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });

  it.each([
    { url: "/cart/claim", headers: auth, payload: undefined, error: "CART_CLAIM_CONFLICT" },
    { url: "/cart/items", headers: {}, payload: mutation, error: "CART_CONFLICT" },
  ])("preserves ownership when checkout wins the lock before $url", async ({ error, ...options }) => {
    const sessionId = newSession();
    const cartId = await seedCart(sessionId, "active");
    cache.get.mockResolvedValue(JSON.stringify({ cartId, createdAt: new Date().toISOString() }));
    const checkout = await pool.connect();
    let inTransaction = false;
    try {
      await checkout.query("begin");
      inTransaction = true;
      await checkout.query("update carts set status = 'checkout_started' where id = $1", [cartId]);
      const request = app.inject({ ...options, method: "POST", cookies: cookies(sessionId) });
      try {
        // The uncommitted transition is invisible to route preflight. Wait until
        // its transaction is queued behind the cart row, then let checkout win.
        await vi.waitFor(async () => {
          await checkout.query("select pg_stat_clear_snapshot()");
          const blocked = await checkout.query<{ waiting: boolean }>(
            `select exists (
               select 1 from pg_stat_activity
               where pg_backend_pid() = any(pg_blocking_pids(pid))
             ) as waiting`,
          );
          expect(blocked.rows[0].waiting).toBe(true);
        }, { timeout: 3000, interval: 15 });
        await checkout.query("commit");
        inTransaction = false;
      } finally {
        if (inTransaction) {
          await checkout.query("rollback");
          inTransaction = false;
        }
        await request;
      }
      const response = await request;
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error });
      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(cache.setEx).not.toHaveBeenCalled();
      expect(cache.del).not.toHaveBeenCalled();
    } finally {
      try {
        if (inTransaction) await checkout.query("rollback");
      } finally {
        checkout.release();
      }
    }

    const carts = await pool.query(
      "select id, status, user_id, revision from carts where guest_token_hash = $1",
      [digest(sessionId)],
    );
    expect(carts.rows).toEqual([{ id: cartId, status: "checkout_started", user_id: null, revision: 0 }]);
    const users = await pool.query("select id from users where auth_subject = $1", [authSubject]);
    expect(users.rows).toEqual([]);
  });
});
