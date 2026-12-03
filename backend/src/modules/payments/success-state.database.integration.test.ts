import { randomUUID } from "node:crypto";
import fastify from "fastify";
import type { Pool } from "pg";
import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadBackendEnvironment } from "../../config/load-environment.js";

loadBackendEnvironment();

const integrationDescribe =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

integrationDescribe("signed Stripe payment delivery", () => {
  let pool: Pool;
  const fabricId = randomUUID();
  const orderId = randomUUID();
  const orderItemId = randomUUID();
  const reservationId = randomUUID();
  const paymentIntentId = `pi_inventory_${randomUUID()}`;
  const checkoutSessionId = `cs_test_${randomUUID().replaceAll("-", "")}`;
  const paymentEventId = `evt_${randomUUID()}`;
  const checkoutEventId = `evt_${randomUUID()}`;
  const repairEventId = `evt_${randomUUID()}`;
  const eventIds = [paymentEventId, checkoutEventId, repairEventId];

  beforeAll(async () => {
    const { createDatabasePool } = await import("../../database/client.js");
    pool = createDatabasePool();
    await pool.query(
      `
        insert into fabrics (
          id, sku, name, quantity_on_hand, quantity_reserved, quantity_sold
        ) values ($1, $2, 'Payment Fabric', 5, 2, 0)
      `,
      [fabricId, `FAB-PAY-${fabricId}`],
    );
    await pool.query(
      `
        insert into orders (
          id, public_order_number, status, payment_status, fulfillment_status,
          customer_email, preferred_contact_method, subtotal_cents, total_cents,
          currency, stripe_payment_intent_id, stripe_checkout_session_id
        ) values (
          $1, $2, 'pending_payment', 'checkout_started', 'not_started',
          'payment-customer@example.test', 'email', 5000, 5000, 'usd', $3, $4
        )
      `,
      [orderId, `PAY-${orderId}`, paymentIntentId, checkoutSessionId],
    );
    await pool.query(
      `
        insert into order_items (
          id, order_id, fabric_id, quantity, unit_amount_cents,
          total_amount_cents, currency, listing_snapshot, customization_snapshot
        ) values ($1, $2, $3, 2, 2500, 5000, 'usd',
                  '{"title":"Payment Stole"}'::jsonb, '{}'::jsonb)
      `,
      [orderItemId, orderId, fabricId],
    );
    await pool.query(
      `
        insert into fabric_reservations (
          id, fabric_id, order_id, order_item_id, quantity, status, expires_at
        ) values ($1, $2, $3, $4, 2, 'active', now() + interval '1 hour')
      `,
      [reservationId, fabricId, orderId, orderItemId],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query("delete from stripe_webhook_events where stripe_event_id = any($1::text[])", [eventIds]);
      await pool.query("delete from fabric_inventory_events where fabric_id = $1", [fabricId]);
      await pool.query("delete from fabric_reservations where id = $1", [reservationId]);
      await pool.query("delete from orders where id = $1", [orderId]);
      await pool.query("delete from fabrics where id = $1", [fabricId]);
    } finally {
      await pool.end();
    }
  });

  it("processes signed webhook replay without duplicating payment, inventory, or confirmation", async () => {
    const readConfirmationIntents = async () => {
      const intents = await pool.query<{ id: string }>(
        `select id from transactional_notification_intents where order_id = $1 and kind = 'order.confirmed'`,
        [orderId],
      );
      return intents.rows;
    };
    const [{ createPaymentsPlugin }, { config }] = await Promise.all([
      import("./plugin.js"),
      import("../../config/index.js")
    ]);
    const webhookSecret = randomUUID();
    const stripe = new Stripe("integration-placeholder", {
      httpClient: Stripe.createFetchHttpClient(async () => {
        throw new Error("This test must not make Stripe API requests.");
      })
    });
    const app = fastify();
    app.decorate("pg", pool);
    try {
      await app.register(createPaymentsPlugin({
        paymentConfig: { ...config.payments, stripe: { webhookSecret } },
        stripeClientFactory: () => stripe
      }), { prefix: "/payments" });

      const eventBody = (id: string, type: string, object: Record<string, unknown>) => ({
        id,
        object: "event",
        type,
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        data: { object }
      });
      const paymentIntentEvent = (id: string) => eventBody(id, "payment_intent.succeeded", {
        id: paymentIntentId,
        object: "payment_intent",
        amount_received: 5000,
        currency: "usd",
        metadata: { order_id: orderId },
        status: "succeeded"
      });
      const deliver = async (event: ReturnType<typeof eventBody>) => {
        const payload = JSON.stringify(event);
        const response = await app.inject({
          method: "POST",
          url: "/payments/webhooks/stripe",
          headers: {
            "content-type": "application/json",
            "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret })
          },
          payload
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ event_type: event.type, received: true });
      };

      const firstEvent = paymentIntentEvent(paymentEventId);
      await deliver(firstEvent);
      const existing = await readConfirmationIntents();
      expect(existing).toHaveLength(1);
      await deliver(eventBody(checkoutEventId, "checkout.session.completed", {
        id: checkoutSessionId,
        object: "checkout.session",
        payment_intent: paymentIntentId,
        payment_status: "paid",
        metadata: { order_id: orderId },
        collected_information: { shipping_details: {
          name: "Test Customer",
          address: { line1: "123 Test Street", city: "San Francisco", state: "CA", postal_code: "94103", country: "US" }
        } }
      }));
      expect(await readConfirmationIntents()).toEqual(existing);
      const shipping = await pool.query("select shipping_address_status from orders where id = $1", [orderId]);
      expect(shipping.rows).toEqual([{ shipping_address_status: "valid" }]);

      // A duplicate skips processing; a distinct event can restore a missing confirmation.
      const removed = await pool.query(
        `delete from transactional_notification_intents where order_id = $1 and kind = 'order.confirmed'`,
        [orderId],
      );
      expect(removed.rowCount).toBe(1);
      await deliver(firstEvent);
      expect(await readConfirmationIntents()).toEqual([]);
      await deliver(paymentIntentEvent(repairEventId));
    } finally {
      await app.close();
    }

    const receipts = await pool.query(
      `select processing_status, attempt_count, payload is null as raw_payload_absent
       from stripe_webhook_events where stripe_event_id = any($1::text[])`,
      [eventIds],
    );
    const processedReceipt = {
      processing_status: "processed", attempt_count: 1, raw_payload_absent: true
    };
    expect(receipts.rows).toEqual([processedReceipt, processedReceipt, processedReceipt]);
    const payment = await pool.query(
      `select payment_status, (
         select count(*)::integer from order_events
         where order_id = orders.id and event_type = 'stripe.payment_succeeded'
       ) as paid_event_count from orders where id = $1`,
      [orderId],
    );
    expect(payment.rows).toEqual([{ payment_status: "paid", paid_event_count: 1 }]);

    const inventory = await pool.query<{
      quantity_on_hand: number;
      quantity_reserved: number;
      quantity_sold: number;
    }>(
      `select quantity_on_hand, quantity_reserved, quantity_sold
       from fabrics where id = $1`,
      [fabricId],
    );
    expect(inventory.rows[0]).toEqual({
      quantity_on_hand: 3,
      quantity_reserved: 0,
      quantity_sold: 2
    });
    const reservation = await pool.query<{ status: string }>(
      "select status from fabric_reservations where id = $1",
      [reservationId],
    );
    expect(reservation.rows[0].status).toBe("converted");
    const events = await pool.query<{ count: number }>(
      `select count(*)::integer as count from fabric_inventory_events
       where order_item_id = $1 and event_type = 'payment_consumed'`,
      [orderItemId],
    );
    expect(events.rows[0].count).toBe(1);
    expect(await readConfirmationIntents()).toHaveLength(1);
  });
});
