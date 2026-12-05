import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadBackendEnvironment } from "../../config/load-environment.js";
import { activePolicyBundle } from "../policies/policy-contract.js";
import { StripeCheckoutProvider } from "./checkout-provider.js";
import { CheckoutRepository } from "./checkout-repository.js";
import { CheckoutService } from "./checkout-service.js";

loadBackendEnvironment();
const databaseDescribe = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
  ? describe : describe.skip;
const contact = {
  customerEmail: "guest-checkout-retry@example.test",
  customerPhone: null,
  preferredContactMethod: "email" as const
};
const policy = {
  bundleVersion: activePolicyBundle.bundleVersion,
  returnsAcknowledged: true as const,
  termsAgreed: true as const
};
const redirects = {
  cancelUrl: "https://storefront.example.test/cart",
  successUrl: "https://storefront.example.test/checkout/confirmation"
};
const credential = { secretKey: "isolated-fake-stripe-credential", apiVersion: "2026-09-30.clover" };

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

databaseDescribe("Guest checkout retries against PostgreSQL", () => {
  let pool: Pool;
  beforeAll(async () => {
    const { createDatabasePool } = await import("../../database/client.js");
    pool = createDatabasePool();
    const { rows } = await pool.query<{ database: string }>("select current_database() as database");
    if (process.env.NODE_ENV !== "test" || !/(?:^|_)test(?:_|$)/.test(rows[0]?.database ?? "")) {
      throw new Error("Guest checkout retry needs a disposable test database");
    }
  });

  afterAll(async () => { await pool?.end(); });

  async function seedCart() {
    // Order policy evidence is immutable; each fixture stays isolated in the disposable database.
    const [cartId, listingId, packageId, variantId, fabricId, itemId] =
      Array.from({ length: 6 }, () => randomUUID());
    const sessionId = `integration_${randomUUID()}`;
    const revision = 7;
    await pool.query(
      `insert into carts (id, guest_token_hash, status, revision, subtotal_cents, expires_at)
       values ($1, $2, 'active', $3, 1800, now() + interval '2 hours')`,
      [cartId, createHash("sha256").update(sessionId).digest("hex"), revision],
    );
    await pool.query(
      `with listing as (
         insert into listings (id, slug, title, status, requires_fabric, base_price_cents)
         values ($1, $1::uuid::text, 'Retry test stole', 'active', true, 1800) returning id
       ), package as (
         insert into listing_customization_sets (id, listing_id, customization_set_id)
         select $2, listing.id, cs.id from listing cross join customization_sets cs
         where cs.kind = 'blank' returning id, listing_id
       )
       insert into listing_price_variants (id, listing_id, listing_customization_set_id,
         variant_key, unit_amount_cents, stripe_product_id, stripe_price_id)
       select $3, listing_id, id, 'blank', 1800, 'prod_' || $3::uuid, 'price_' || $3::uuid
       from package`, [listingId, packageId, variantId],
    );
    await pool.query(
      "insert into fabrics (id, name, quantity_on_hand, quantity_reserved) values ($1, 'Retry Test Navy', 5, 1)",
      [fabricId],
    );
    await pool.query("insert into listing_fabrics (listing_id, fabric_id) values ($1, $2)", [listingId, fabricId]);
    await pool.query(
      `insert into cart_items (id, cart_id, listing_id, listing_customization_set_id,
         listing_price_variant_id, fabric_id, quantity, unit_amount_cents,
         production_priority_code, production_estimate_snapshot, customization_payload)
       values ($1, $2, $3, $4, $5, $6, 1, 1800, 'standard', $7::jsonb,
         '{"fontOptionId":null,"imageAssetId":null,"line1":"","line2":"","trimOptionId":null}'::jsonb)`,
      [itemId, cartId, listingId, packageId, variantId, fabricId, JSON.stringify({
        maximumBusinessDays: 6, minimumBusinessDays: 3, priorityCode: "standard",
        priorityLabel: "Standard", quotedAt: new Date().toISOString(),
        ruleId: randomUUID(), ruleRevision: 1, schemaVersion: 1
      })],
    );
    const { rows: [{ id: reservationId }] } = await pool.query<{ id: string }>(
      `insert into fabric_reservations (fabric_id, cart_id, cart_item_id, quantity, expires_at)
       values ($1, $2, $3, 1, now() + interval '90 minutes') returning id`,
      [fabricId, cartId, itemId],
    );
    return { owner: { cartId, sessionId, expectedRevision: revision }, variantId, reservationId };
  }

  function fakeStripe(first: "never_arrived" | "lost_response" | "succeeds" = "lost_response") {
    type Params = Stripe.Checkout.SessionCreateParams;
    const payable = new Map<string, { params: Params; session: Stripe.Checkout.Session }>();
    let currentStatus: "open" | "complete" = "open";
    let beforeCreate: (() => Promise<void>) | undefined;
    let beforeRetrieve: (() => Promise<void>) | undefined;
    const create = vi.fn(async (params: Params, options: Stripe.RequestOptions) => {
      const index = create.mock.calls.length;
      const key = options.idempotencyKey!;
      if (beforeCreate) await beforeCreate();
      if (index === 1 && first === "never_arrived") throw new Error("transport failed before send");
      const original = payable.get(key);
      let result = original;
      if (!result) {
        const id = `cs_test_${randomUUID().replaceAll("-", "")}`;
        result = { params, session: {
          id, customer: null, status: "open", payment_status: "unpaid",
          expires_at: params.expires_at,
          url: `https://checkout.stripe.com/c/pay/${id}`
        } as Stripe.Checkout.Session };
        payable.set(key, result);
      } else {
        expect(params).toEqual(result.params);
      }
      if (index === 1 && first === "lost_response") throw new Error("transport lost the first response");
      return result.session;
    });
    const retrieve = vi.fn(async (id: string) => {
      if (beforeRetrieve) await beforeRetrieve();
      const session = [...payable.values()].find(record => record.session.id === id)?.session;
      expect(session).toBeDefined();
      return { ...session!, status: currentStatus,
        ...(currentStatus === "complete" ? { payment_status: "paid" as const, url: null } : {})
      };
    });
    return {
      create, retrieve, payable,
      client: { checkout: { sessions: { create, retrieve } } } as unknown as Pick<Stripe, "checkout">,
      complete: () => { currentStatus = "complete"; },
      pauseCreate: (fn: () => Promise<void>) => { beforeCreate = fn; },
      pauseRetrieve: (fn?: () => Promise<void>) => { beforeRetrieve = fn; }
    };
  }

  function makeService(stripe: ReturnType<typeof fakeStripe>, {
    scope = credential, clock = { now: () => new Date() }, urls = redirects,
    repository = new CheckoutRepository(pool)
  } = {}) {
    return new CheckoutService({
      provider: new StripeCheckoutProvider(stripe.client, scope),
      clock, observer: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      redirects: urls, repository
    });
  }

  it.each(["never_arrived", "lost_response"] as const)(
    "recovers %s with the original body, order and only one payable Stripe session",
    async (first) => {
      const { owner, reservationId } = await seedCart();
      const stripe = fakeStripe(first);
      await expect(makeService(stripe).startCheckout(owner, contact, policy))
        .rejects.toMatchObject({ name: "CheckoutProviderError" });
      const read = () => pool.query(
        `select o.id, o.payment_status, o.stripe_checkout_session_id,
           (select count(*)::int from order_policy_assertions where order_id = o.id) as policies,
           (select count(*)::int from fabric_reservations where order_id = o.id and status = 'active') as holds
         from orders o where o.cart_id = $1`, [owner.cartId],
      );
      const { rows: [unbound] } = await read();
      expect(unbound).toMatchObject({ payment_status: "failed", stripe_checkout_session_id: null, policies: 1, holds: 1 });
      const recovery = makeService(stripe);
      const recovered = first === "never_arrived"
        ? await recovery.startCheckout({ cartId: owner.cartId, sessionId: owner.sessionId },
            { ...contact, customerEmail: "new-contact@example.test" }, policy)
        : await recovery.resumeGuestCheckout(owner);
      expect(recovered).toMatchObject({ orderId: unbound.id });
      expect(stripe.create).toHaveBeenCalledTimes(2);
      expect(stripe.create.mock.calls[1]).toEqual(stripe.create.mock.calls[0]);
      expect(stripe.create.mock.calls[1][0].customer_email).toBe(contact.customerEmail);
      const { rows: [hold] } = await pool.query<{ expires_at: Date }>(
        "select expires_at from fabric_reservations where id = $1", [reservationId],
      );
      expect(stripe.create.mock.calls[1][0].expires_at).toBeLessThanOrEqual(hold.expires_at.getTime() / 1000);
      await expect(recovery.resumeGuestCheckout(owner)).resolves.toEqual(recovered);
      expect(stripe.create).toHaveBeenCalledTimes(2);
      expect(stripe.payable.size).toBe(1);
      const { rows } = await read();
      expect(rows).toEqual([{ id: unbound.id, payment_status: "checkout_started",
        stripe_checkout_session_id: recovered.checkoutSessionId, policies: 1, holds: 1 }]);
    },
  );

  it("rejects an unbound replay after credential, redirect, revision or cutoff drift", async () => {
    const { owner } = await seedCart();
    const stripe = fakeStripe();
    await expect(makeService(stripe).startCheckout(owner, contact, policy)).rejects.toThrow();
    await expect(makeService(stripe, { scope: { ...credential, secretKey: "rotated-test-credential" } })
      .resumeGuestCheckout(owner)).rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
    await expect(makeService(stripe, { urls: { ...redirects, cancelUrl: "https://other.example.test/cart" } })
      .resumeGuestCheckout(owner)).rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
    await expect(makeService(stripe, { clock: { now: () => new Date(Date.now() + 15 * 60_000) } })
      .resumeGuestCheckout(owner)).rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
    await pool.query("update carts set revision = revision + 1 where id = $1", [owner.cartId]);
    await expect(makeService(stripe).startCheckout({ cartId: owner.cartId, sessionId: owner.sessionId }, contact, policy))
      .rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
    expect(stripe.create).toHaveBeenCalledOnce();
  });

  it("does not redirect to a cached open session if the fresh Stripe result is complete", async () => {
    const { owner } = await seedCart();
    const stripe = fakeStripe();
    await expect(makeService(stripe).startCheckout(owner, contact, policy)).rejects.toThrow();
    stripe.complete();
    await expect(makeService(stripe).resumeGuestCheckout(owner)).rejects.toMatchObject({
      name: "CheckoutAlreadyCompleteError",
      checkoutSessionId: [...stripe.payable.values()][0].session.id
    });
    expect(stripe.payable.size).toBe(1);
    expect(stripe.retrieve).toHaveBeenCalledOnce();
  });

  it("uses only one provider session when two authenticated-by-cookie resumes overlap", async () => {
    const { owner } = await seedCart();
    const stripe = fakeStripe();
    await expect(makeService(stripe).startCheckout(owner, contact, policy)).rejects.toThrow();
    const entered = gate();
    const release = gate();
    let arrivals = 0;
    stripe.pauseCreate(async () => {
      if (++arrivals === 2) entered.open();
      await release.wait;
    });
    const callbacks = Promise.all([
      makeService(stripe).resumeGuestCheckout(owner), makeService(stripe).resumeGuestCheckout(owner)
    ]);
    const result = callbacks.then(([first, second]) => expect(first).toEqual(second));
    try {
      await Promise.race([entered.wait, result]);
    } finally {
      release.open();
      await result;
    }
    expect(stripe.create).toHaveBeenCalledTimes(3);
    expect(stripe.payable.size).toBe(1);
  });

  it("stays retryable without sending a second create while the first request is in flight", async () => {
    const { owner } = await seedCart();
    const stripe = fakeStripe();
    const entered = gate();
    const release = gate();
    stripe.pauseCreate(async () => { entered.open(); await release.wait; });
    const initial = expect(makeService(stripe).startCheckout(owner, contact, policy))
      .rejects.toMatchObject({ name: "CheckoutProviderError" });
    try {
      await Promise.race([entered.wait, initial]);
      await expect(makeService(stripe).resumeGuestCheckout(owner))
        .rejects.toMatchObject({ name: "CheckoutProviderError" });
      expect(stripe.create).toHaveBeenCalledOnce();
    } finally {
      release.open();
      await initial;
    }
    await expect(makeService(stripe).resumeGuestCheckout(owner)).resolves.toMatchObject({
      checkoutSessionId: [...stripe.payable.values()][0].session.id
    });
    expect(stripe.create).toHaveBeenCalledTimes(2);
    expect(stripe.payable.size).toBe(1);
  });

  it("replays safely after a transient failure to save the recovered binding", async () => {
    const { owner } = await seedCart();
    const stripe = fakeStripe();
    const repository = new CheckoutRepository(pool);
    await expect(makeService(stripe).startCheckout(owner, contact, policy)).rejects.toThrow();
    vi.spyOn(repository, "finalizeCheckout").mockRejectedValueOnce(new Error("temporary database failure"));
    const recovery = makeService(stripe, { repository });
    await expect(recovery.resumeGuestCheckout(owner)).rejects.toMatchObject({ name: "CheckoutProviderError" });
    await expect(recovery.resumeGuestCheckout(owner)).resolves.toMatchObject({
      checkoutSessionId: [...stripe.payable.values()][0].session.id
    });
    expect(stripe.create).toHaveBeenCalledTimes(3);
    expect(stripe.payable.size).toBe(1);
  });

  it.each([false, true])(
    "recovers the first provider result when its binding response fails (committed: %s)",
    async (committed) => {
      const { owner } = await seedCart();
      const stripe = fakeStripe("succeeds");
      const repository = new CheckoutRepository(pool);
      const bind = repository.finalizeCheckout.bind(repository);
      vi.spyOn(repository, "finalizeCheckout").mockImplementationOnce(async (...args) => {
        if (committed) await bind(...args);
        throw new Error("temporary error saving first binding");
      });
      await expect(makeService(stripe, { repository }).startCheckout(owner, contact, policy))
        .rejects.toMatchObject({ name: "CheckoutProviderError" });
      const { rows: [first] } = await pool.query(
        "select id, payment_status, stripe_checkout_session_id from orders where cart_id = $1",
        [owner.cartId],
      );
      const sessionId = [...stripe.payable.values()][0].session.id;
      expect(first.payment_status).toBe(committed ? "checkout_started" : "failed");
      expect(first.stripe_checkout_session_id).toBe(committed ? sessionId : null);
      await expect(makeService(stripe).resumeGuestCheckout(owner))
        .resolves.toMatchObject({ orderId: first.id, checkoutSessionId: sessionId });
      expect(stripe.create).toHaveBeenCalledTimes(committed ? 1 : 2);
      if (!committed) expect(stripe.create.mock.calls[1]).toEqual(stripe.create.mock.calls[0]);
      expect(stripe.payable.size).toBe(1);
    },
  );

  it("never downgrades a paid order when settlement wins before recovery binds it", async () => {
    const { owner } = await seedCart();
    const stripe = fakeStripe();
    await expect(makeService(stripe).startCheckout(owner, contact, policy)).rejects.toThrow();
    const entered = gate();
    const release = gate();
    stripe.pauseCreate(async () => { entered.open(); await release.wait; });
    const sessionId = [...stripe.payable.values()][0].session.id;
    const result = expect(makeService(stripe).resumeGuestCheckout(owner)).rejects.toMatchObject({
      name: "CheckoutAlreadyCompleteError", checkoutSessionId: sessionId
    });
    try {
      await Promise.race([entered.wait, result]);
      await pool.query(
        `update orders set status = 'paid', payment_status = 'paid', paid_at = now(), stripe_checkout_session_id = $2
         where cart_id = $1`, [owner.cartId, sessionId],
      );
    } finally {
      release.open();
      await result;
    }
    const { rows } = await pool.query("select payment_status from orders where cart_id = $1", [owner.cartId]);
    expect(rows).toEqual([{ payment_status: "paid" }]);
    expect(stripe.payable.size).toBe(1);
  });

  it.each(["catalog", "hold"])(
    "denies the first create response and later Resume if the %s changes during Stripe I/O",
    async (drift) => {
      const { owner, variantId, reservationId } = await seedCart();
      const stripe = fakeStripe("succeeds");
      const entered = gate();
      const release = gate();
      const pause = async () => { entered.open(); await release.wait; };
      if (drift === "catalog") stripe.pauseCreate(pause);
      else stripe.pauseRetrieve(pause);
      const service = makeService(stripe);
      const completion = expect(service.startCheckout(owner, contact, policy)).rejects.toMatchObject({
        code: "CHECKOUT_RESUME_UNAVAILABLE"
      });
      try {
        await Promise.race([entered.wait, completion]);
        if (drift === "catalog") {
          await pool.query("update listing_price_variants set stripe_price_id = $2 where id = $1", [
            variantId, `price_changed_${variantId}`
          ]);
        } else {
          await pool.query("update fabric_reservations set expires_at = now() + interval '60 minutes' where id = $1", [
            reservationId
          ]);
        }
      } finally {
        release.open();
        await completion;
      }
      stripe.pauseRetrieve();
      await expect(service.resumeGuestCheckout(owner)).rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
      expect(stripe.create).toHaveBeenCalledOnce();
      expect(stripe.payable.size).toBe(1);
    },
  );
});
