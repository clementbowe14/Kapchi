import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CheckoutProviderPriceUnavailableError,
  StripeCheckoutProvider
} from "./checkout-provider.js";

const checkoutInput = {
  cancelUrl: "https://kapchi.test/cart",
  customerEmail: "customer@example.com",
  lines: [{ quantity: 2, stripePriceId: "price_test_stole" }],
  orderId: "order-123",
  successUrl: "https://kapchi.test/orders"
};

describe("StripeCheckoutProvider", () => {
  it("maps the provider-neutral checkout request to Stripe", async () => {
    const create = vi.fn(async () => ({
      customer: "cus_test_123",
      expires_at: 1_786_105_800,
      id: "cs_test_123",
      payment_status: "unpaid",
      status: "open",
      url: "https://checkout.stripe.test/session"
    }));
    const provider = new StripeCheckoutProvider({
      checkout: { sessions: { create } }
    } as never);

    const session = await provider.createSession(
      checkoutInput,
      "cart-checkout:order-123",
    );

    expect(create).toHaveBeenCalledWith(
      {
        cancel_url: "https://kapchi.test/cart",
        client_reference_id: "order-123",
        customer_email: "customer@example.com",
        line_items: [{ price: "price_test_stole", quantity: 2 }],
        metadata: { order_id: "order-123" },
        mode: "payment",
        payment_intent_data: { metadata: { order_id: "order-123" } },
        shipping_address_collection: { allowed_countries: ["US"] },
        success_url: "https://kapchi.test/orders"
      },
      { idempotencyKey: "cart-checkout:order-123" },
    );
    expect(session).toEqual({
      customerId: "cus_test_123",
      expiresAt: new Date(1_786_105_800_000),
      id: "cs_test_123",
      paymentStatus: "unpaid",
      status: "open",
      url: "https://checkout.stripe.test/session"
    });
  });

  it("retrieves and normalizes an existing Stripe session", async () => {
    const retrieve = vi.fn(async () => ({
      customer: null,
      expires_at: null,
      id: "cs_test_existing",
      payment_status: "paid",
      status: "complete",
      url: null
    }));
    const provider = new StripeCheckoutProvider({
      checkout: { sessions: { retrieve } }
    } as never);

    const session = await provider.retrieveSession("cs_test_existing");

    expect(retrieve).toHaveBeenCalledWith("cs_test_existing");
    expect(session).toEqual({
      customerId: null,
      expiresAt: null,
      id: "cs_test_existing",
      paymentStatus: "paid",
      status: "complete",
      url: null
    });
  });

  it("MACs the actual outgoing guest parameters and canonicalizes reordered lines", async () => {
    const create = vi.fn(async (_params: unknown, _options: unknown) => ({ id: "cs_test_123" }));
    const stripe = { checkout: { sessions: { create } } } as never;
    const scope = { secretKey: "sk_test_checkout_scope", apiVersion: "2026-02-25.clover" };
    const provider = new StripeCheckoutProvider(stripe, scope);
    const input = {
      ...checkoutInput,
      expiresAtSeconds: 1_786_105_800,
      lines: [
        { quantity: 3, stripePriceId: "price_B" },
        { quantity: 2, stripePriceId: "price_A" },
        { quantity: 1, stripePriceId: "price_A" }
      ]
    };
    const reordered = { ...input, lines: [...input.lines].reverse() };
    const key = "cart-checkout:order-123";

    await provider.createSession(input, key);
    await new StripeCheckoutProvider(stripe, scope).createSession(reordered, key);

    const [[params, options], replay] = create.mock.calls;
    expect(replay).toEqual([params, options]);
    expect(params).toMatchObject({
      expires_at: input.expiresAtSeconds,
      line_items: [
        { quantity: 1, price: "price_A" },
        { quantity: 2, price: "price_A" },
        { quantity: 3, price: "price_B" }
      ]
    });
    expect(input.lines[0]).toEqual({ quantity: 3, stripePriceId: "price_B" });

    const fingerprint = provider.fingerprintGuestSession!(input);
    expect(fingerprint).toBe(createHmac("sha256", scope.secretKey)
      .update(JSON.stringify(["kapchi-guest-checkout-v1", scope.apiVersion, params]))
      .digest("hex"));
    expect(provider.fingerprintGuestSession!(reordered)).toBe(fingerprint);
    for (const changed of [
      { ...input, cancelUrl: "https://kapchi.test/other" },
      { ...input, successUrl: "https://kapchi.test/other" },
      { ...input, customerEmail: "different@example.com" },
      { ...input, expiresAtSeconds: input.expiresAtSeconds + 1 },
      { ...input, lines: [{ ...input.lines[0], quantity: 4 }] }
    ]) {
      expect(provider.fingerprintGuestSession!(changed)).not.toBe(fingerprint);
    }
    for (const changed of [
      { ...scope, secretKey: "sk_test_rotated" },
      { ...scope, apiVersion: "2026-11-18.endive" }
    ]) {
      expect(new StripeCheckoutProvider(stripe, changed).fingerprintGuestSession!(input)).not.toBe(fingerprint);
    }
  });

  it.each([
    "line_items[0][price]",
    "line_items[12].price",
    "line_items.3.price"
  ])("sanitizes a missing Checkout line item Price at %s", async (param) => {
    const create = vi.fn(async () => {
      throw Object.assign(
        new Error("No such price: price_private_provider_value"),
        {
          code: "resource_missing",
          param,
          raw: { request_log_url: "https://dashboard.stripe.test/private" }
        },
      );
    });
    const provider = new StripeCheckoutProvider({
      checkout: { sessions: { create } }
    } as never);

    const result = provider.createSession(
      checkoutInput,
      "cart-checkout:order-123",
    );

    await expect(result).rejects.toBeInstanceOf(
      CheckoutProviderPriceUnavailableError,
    );
    await expect(result).rejects.toMatchObject({
      code: "resource_missing",
      message: "A checkout line item Price is unavailable.",
      name: "CheckoutProviderPriceUnavailableError"
    });
  });

  it.each([
    { code: "resource_missing", param: "customer" },
    { code: "resource_missing", param: "line_items[0][quantity]" },
    {
      code: "resource_missing",
      param: "line_items[0][price_data][product]"
    },
    { code: "resource_missing", param: "price" },
    { code: "authentication_error" },
    { code: "rate_limit", param: "line_items[0][price]" },
    { code: "api_error", statusCode: 500 },
    { code: "ETIMEDOUT" },
    { code: "resource_missing" }
  ])("preserves nonmatching provider failures %#", async (details) => {
    const providerError = Object.assign(
      new Error("private provider failure details"),
      details,
    );
    const create = vi.fn(async () => {
      throw providerError;
    });
    const provider = new StripeCheckoutProvider({
      checkout: { sessions: { create } }
    } as never);

    await expect(
      provider.createSession(checkoutInput, "cart-checkout:order-123"),
    ).rejects.toBe(providerError);
  });
});
