import { createHash, randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import fastify from "fastify";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadBackendEnvironment } from "../../config/load-environment.js";
import { CheckoutRepository } from "./checkout-repository.js";
import { CheckoutService } from "./checkout-service.js";
import type { CheckoutProviderSession } from "./checkout-provider.js";
import { snapshotForInsertion } from "../policies/policy-contract.js";
import { authPlugin } from "../auth/index.js";
import { createPaymentsPlugin } from "./plugin.js";

loadBackendEnvironment();

const integrationDescribe =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

integrationDescribe("CheckoutRepository against PostgreSQL", () => {
  let cartIds: string[] = [];
  let orderIds: string[] = [];
  let pool: Pool;

  beforeAll(async () => {
    const { createDatabasePool } = await import("../../database/client.js");
    pool = createDatabasePool();
    const { rows } = await pool.query<{ name: string }>("select current_database() as name");
    if (process.env.NODE_ENV !== "test" || !/(?:^|_)test(?:_|$)/.test(rows[0]?.name ?? "")) {
      throw new Error("Checkout repository tests require a disposable test database");
    }
  });

  afterEach(async () => {
    if (orderIds.length > 0) {
      await pool.query("delete from orders where id = any($1::uuid[])", [orderIds]);
    }
    if (cartIds.length > 0) {
      await pool.query("delete from carts where id = any($1::uuid[])", [cartIds]);
    }
    cartIds = [];
    orderIds = [];
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("only releases the live, eligible binding to its guest owner and revision", async () => {
    const [cartId, orderId, listingId, customizationId, variantId, fabricId,
      itemId, reservationId, orderItemId, siblingId, extraReservationId, wrongItemId] =
      Array.from({ length: 12 }, () => randomUUID());
    const sessionId = `integration_${randomUUID()}`;
    const guestHash = createHash("sha256").update(sessionId).digest("hex");
    const binding = {
      orderId, publicOrderNumber: `RESUME-${orderId}`,
      sessionId: `cs_test_${orderId.replaceAll("-", "")}`
    };
    const policy = snapshotForInsertion();
    const owner = { cartId, sessionId, expectedRevision: 7 };
    const repository = new CheckoutRepository(pool);
    // Policy assertions are immutable. This uniquely keyed fixture stays in the disposable database.
    await pool.query(
      `insert into carts (id, guest_token_hash, status, revision, subtotal_cents, expires_at)
       values ($1, $2, 'checkout_started', 7, 1800, now() + interval '1 hour')`,
      [cartId, guestHash],
    );
    await pool.query(
      `insert into orders (id, public_order_number, cart_id, status, payment_status,
                           stripe_checkout_session_id, subtotal_cents, total_cents)
       values ($1, $2, $3, 'pending_payment', 'checkout_started', $4, 1800, 1800)`,
      [orderId, binding.publicOrderNumber, cartId, binding.sessionId],
    );
    await expect(repository.findGuestCheckoutBinding(owner)).resolves.toBeNull();
    await pool.query(
      `insert into order_policy_assertions (
         order_id, schema_version, bundle_version, effective_date, checkout_statement_version,
         checkout_statement_digest, documents, assertions
       ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
      [orderId, policy.schemaVersion, policy.bundleVersion, policy.effectiveDate,
        policy.checkoutStatement.version, policy.checkoutStatement.digest,
        JSON.stringify(policy.documents), JSON.stringify(policy.assertions)],
    );
    await pool.query(
      `with listing as (
         insert into listings (id, slug, title, status, requires_fabric, base_price_cents)
         values ($1, $1::uuid::text, 'Resume test item', 'active', true, 1800) returning id
       ), customization as (
         insert into listing_customization_sets (id, listing_id, customization_set_id)
         select $2, listing.id, cs.id from listing cross join customization_sets cs
         where cs.kind = 'blank' returning id, listing_id
       )
       insert into listing_price_variants (id, listing_id, listing_customization_set_id,
         variant_key, unit_amount_cents, stripe_product_id, stripe_price_id)
       select $3, listing_id, id, 'blank', 1800, 'prod_' || $3::uuid, 'price_' || $3::uuid
       from customization`,
      [listingId, customizationId, variantId],
    );
    await pool.query("insert into fabrics (id, name, quantity_on_hand) values ($1, 'Test Navy', 5)", [fabricId]);
    await pool.query("insert into listing_fabrics (listing_id, fabric_id) values ($1, $2)", [listingId, fabricId]);
    await pool.query(
      `insert into cart_items (id, cart_id, listing_id, listing_customization_set_id,
         listing_price_variant_id, fabric_id, quantity, unit_amount_cents,
         production_priority_code, production_estimate_snapshot, customization_payload)
       values ($1, $2, $3, $4, $5, $6, 1, 1800, 'standard', $7::jsonb,
         '{"fontOptionId":null,"imageAssetId":null,"line1":"","line2":"","trimOptionId":null}'::jsonb)`,
      [itemId, cartId, listingId, customizationId, variantId, fabricId, JSON.stringify({
        maximumBusinessDays: 7, minimumBusinessDays: 5, priorityCode: "standard",
        priorityLabel: "Standard", quotedAt: "2026-10-01T16:00:00.000Z",
        ruleId: randomUUID(), ruleRevision: 1, schemaVersion: 1
      })],
    );
    await pool.query(
      `insert into order_items (id, order_id, fabric_id, quantity,
          unit_amount_cents, total_amount_cents, listing_snapshot)
       values ($1, $2, $3, 1, 1800, 1800, '{}')`,
      [orderItemId, orderId, fabricId],
    );
    await pool.query(
      `insert into fabric_reservations (
         id, fabric_id, cart_id, cart_item_id, order_id, order_item_id, quantity, expires_at
       ) values ($1, $2, $3, $4, $5, $6, 1, now() + interval '1 hour')`,
      [reservationId, fabricId, cartId, itemId, orderId, orderItemId],
    );

    const providerSession: CheckoutProviderSession = {
      id: binding.sessionId, status: "open", paymentStatus: "unpaid", customerId: null,
      expiresAt: new Date(Date.now() + 3600_000), url: "https://checkout.stripe.com/c/pay/test"
    };
    const createSession = vi.fn();
    const retrieveSession = vi.fn().mockResolvedValue(providerSession);
    const service = new CheckoutService({
      clock: { now: () => new Date() },
      observer: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      redirects: { cancelUrl: "https://kapchi.test/cart", successUrl: "https://kapchi.test/orders" },
      provider: { createSession, retrieveSession },
      repository
    });
    async function expectResumeDenied() {
      await expect(service.resumeGuestCheckout(owner)).rejects.toMatchObject({
        code: "CHECKOUT_RESUME_UNAVAILABLE"
      });
    }
    await expect(repository.findGuestCheckoutBinding(owner)).resolves.toEqual(binding);
    await expect(repository.findGuestCheckoutBinding({ ...owner, expectedRevision: 6 })).resolves.toBeNull();
    await expect(repository.findGuestCheckoutBinding({ ...owner, sessionId: randomUUID() })).resolves.toBeNull();
    await expect(service.resumeGuestCheckout(owner)).resolves.toMatchObject({ checkoutSessionId: binding.sessionId });

    await pool.query("update fabric_reservations set order_item_id = null where id = $1", [reservationId]);
    await expectResumeDenied();
    await pool.query(
      `insert into order_items (id, order_id, quantity, unit_amount_cents, total_amount_cents, listing_snapshot)
       values ($1, $2, 1, 0, 0, '{}')`,
      [wrongItemId, orderId],
    );
    await pool.query("update fabric_reservations set order_item_id = $2 where id = $1", [reservationId, wrongItemId]);
    await expectResumeDenied();
    await pool.query("update fabric_reservations set order_item_id = $2 where id = $1", [reservationId, orderItemId]);
    await pool.query("delete from order_items where id = $1", [wrongItemId]);
    await pool.query(
      `insert into fabric_reservations (id, fabric_id, order_id, quantity, expires_at)
       values ($1, $2, $3, 1, now() + interval '1 hour')`,
      [extraReservationId, fabricId, orderId],
    );
    await expectResumeDenied();
    await pool.query("delete from fabric_reservations where id = $1", [extraReservationId]);
    await pool.query("update fabric_reservations set expires_at = now() - interval '1 second' where id = $1", [reservationId]);
    await expectResumeDenied();
    await pool.query("update fabric_reservations set expires_at = now() + interval '1 hour' where id = $1", [reservationId]);

    await pool.query(
      `insert into orders (id, public_order_number, cart_id, status, payment_status)
       values ($1, $2, $3, 'pending_payment', 'failed')`,
      [siblingId, `RESUME-${siblingId}`, cartId],
    );
    const priorCalls = retrieveSession.mock.calls.length;
    await expectResumeDenied();
    expect(retrieveSession).toHaveBeenCalledTimes(priorCalls);
    await pool.query("delete from orders where id = $1", [siblingId]);

    let signalStart!: () => void;
    let releaseProvider!: (session: CheckoutProviderSession) => void;
    const started = new Promise<void>((resolve) => { signalStart = resolve; });
    const released = new Promise<CheckoutProviderSession>((resolve) => { releaseProvider = resolve; });
    retrieveSession.mockImplementationOnce(() => {
      signalStart();
      return released;
    });
    const result = expectResumeDenied();
    try {
      await Promise.race([started, result]);
      await pool.query("update orders set status = 'paid', payment_status = 'paid', paid_at = now() where id = $1", [orderId]);
    } finally {
      releaseProvider(providerSession);
      await result;
    }
    await expect(repository.findGuestCheckoutBinding(owner)).resolves.toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    const orders = await pool.query("select id from orders where cart_id = $1", [cartId]);
    expect(orders.rows).toEqual([{ id: orderId }]);

    const newerCartId = randomUUID();
    cartIds.push(newerCartId);
    await pool.query(
      `insert into carts (id, guest_token_hash, status, expires_at, created_at)
       values ($1, $2, 'checkout_started', now() + interval '1 hour', now() + interval '1 minute')`,
      [newerCartId, guestHash],
    );
    const app = fastify();
    try {
      await app.register(cookie);
      await app.register(authPlugin);
      app.decorate("pg", pool);
      await app.register(createPaymentsPlugin({
        checkoutRepositoryFactory: () => repository,
        stripeClientFactory: () => ({ webhooks: {} }) as never
      }), { prefix: "/payments" });
      const url = `/payments/checkout-sessions/${binding.sessionId}/status`;
      const status = await app.inject({ url, cookies: { session_id: sessionId } });
      expect(status.statusCode).toBe(200);
      expect(status.json()).toMatchObject({ orderId, paymentStatus: "paid" });
      const denied = await app.inject({ url, cookies: { session_id: `foreign_${randomUUID()}` } });
      expect(denied.statusCode).toBe(404);
      expect(denied.json()).toMatchObject({ error: "CHECKOUT_NOT_FOUND" });
    } finally {
      await app.close();
    }
  });

  it("persists one event for concurrent deterministic failures", async () => {
    const cartId = randomUUID();
    const orderId = randomUUID();
    cartIds.push(cartId);
    orderIds.push(orderId);
    const userId = `catalog-failure-integration-${cartId}`;

    await pool.query(
      `
        insert into carts (
          id, user_id, status, currency, subtotal_cents, expires_at
        ) values ($1, $2, 'checkout_started', 'usd', 4500, now() + interval '1 hour')
      `,
      [cartId, userId],
    );
    await pool.query(
      `
        insert into orders (
          id, public_order_number, user_id, cart_id, status, payment_status,
          subtotal_cents, total_cents, currency
        ) values (
          $1, $2, $3, $4, 'pending_payment', 'checkout_started',
          4500, 4500, 'usd'
        )
      `,
      [orderId, `CATALOG-${orderId}`, userId, cartId],
    );

    const repository = new CheckoutRepository(pool);
    const dispositions = await Promise.all([
      repository.markCatalogUnavailable(orderId),
      repository.markCatalogUnavailable(orderId)
    ]);
    expect(dispositions.filter((result) => result.orderRetired)).toHaveLength(1);

    const order = await pool.query<{
      payment_status: string;
      status: string;
      stripe_checkout_session_id: string | null;
    }>(
      `select status, payment_status, stripe_checkout_session_id
       from orders where id = $1`,
      [orderId],
    );
    expect(order.rows).toEqual([{
      payment_status: "failed",
      status: "cancelled",
      stripe_checkout_session_id: null
    }]);

    const events = await pool.query<{
      actor_type: string;
      event_type: string;
      metadata: Record<string, unknown>;
      to_value: string | null;
    }>(
      `select actor_type, event_type, to_value, metadata
       from order_events
       where order_id = $1 and event_type = 'checkout.catalog_unavailable'`,
      [orderId],
    );
    expect(events.rows).toEqual([{
      actor_type: "system",
      event_type: "checkout.catalog_unavailable",
      metadata: {
        reason: "missing_checkout_line_item_price",
        source: "stripe_checkout_session"
      },
      to_value: "failed"
    }]);

    const cart = await pool.query<{ status: string }>(
      "select status from carts where id = $1",
      [cartId],
    );
    expect(cart.rows).toEqual([{ status: "active" }]);
  });

  it("abandons a stale checkout cart when the owner has an active replacement", async () => {
    const staleCartId = randomUUID();
    const activeCartId = randomUUID();
    const orderId = randomUUID();
    const userId = `catalog-failure-sibling-${staleCartId}`;
    cartIds.push(staleCartId, activeCartId);
    orderIds.push(orderId);

    await pool.query(
      `
        insert into carts (
          id, user_id, status, currency, subtotal_cents, expires_at
        ) values
          ($1, $3, 'checkout_started', 'usd', 4500, now() + interval '1 hour'),
          ($2, $3, 'active', 'usd', 9000, now() + interval '1 hour')
      `,
      [staleCartId, activeCartId, userId],
    );
    await pool.query(
      `
        insert into orders (
          id, public_order_number, user_id, cart_id, status, payment_status,
          subtotal_cents, total_cents, currency
        ) values (
          $1, $2, $3, $4, 'pending_payment', 'failed', 4500, 4500, 'usd'
        )
      `,
      [orderId, `CATALOG-${orderId}`, userId, staleCartId],
    );

    const disposition = await new CheckoutRepository(pool).markCatalogUnavailable(orderId);

    expect(disposition).toEqual({
      cartId: staleCartId,
      cartStatus: "abandoned",
      orderRetired: true
    });
    const carts = await pool.query<{ id: string; status: string }>(
      "select id, status from carts where id = any($1::uuid[]) order by id",
      [[staleCartId, activeCartId]],
    );
    expect(new Map(carts.rows.map((cart) => [cart.id, cart.status]))).toEqual(
      new Map([
        [staleCartId, "abandoned"],
        [activeCartId, "active"]
      ]),
    );

    const order = await pool.query<{ payment_status: string; status: string }>(
      "select status, payment_status from orders where id = $1",
      [orderId],
    );
    expect(order.rows).toEqual([{ payment_status: "failed", status: "cancelled" }]);
  });
});
