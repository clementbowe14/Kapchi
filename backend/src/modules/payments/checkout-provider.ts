import { createHmac } from "node:crypto";
import type Stripe from "stripe";
import type { GuestCheckoutReplayInput } from "./checkout-types.js";

export type CheckoutProviderSession = {
  customerId: string | null;
  expiresAt: Date | null;
  id: string;
  paymentStatus: string;
  status: string | null;
  url: string | null;
};

export type CreateCheckoutProviderSession = Omit<GuestCheckoutReplayInput, "expiresAtSeconds"> & {
  cancelUrl: string;
  expiresAtSeconds?: number;
  successUrl: string;
};

type CreateGuestCheckoutProviderSession = CreateCheckoutProviderSession & GuestCheckoutReplayInput;

export interface CheckoutProvider {
  readonly fingerprintGuestSession?: (input: CreateGuestCheckoutProviderSession) => string;
  createSession(
    input: CreateCheckoutProviderSession,
    idempotencyKey: string,
  ): Promise<CheckoutProviderSession>;
  retrieveSession(sessionId: string): Promise<CheckoutProviderSession>;
}

export type StripePaymentsClient = Pick<Stripe, "checkout" | "webhooks">;
export type StripeCheckoutScope = {
  secretKey: string;
  apiVersion: string;
};


type StripeErrorDetails = {
  code?: unknown;
  param?: unknown;
};

const checkoutLineItemPriceParam =
  /^line_items(?:\[\d+\]|\.\d+)(?:\[price\]|\.price)$/;

export class CheckoutProviderPriceUnavailableError extends Error {
  readonly code = "resource_missing";

  constructor() {
    super("A checkout line item Price is unavailable.");
    this.name = "CheckoutProviderPriceUnavailableError";
  }
}

function isMissingCheckoutLineItemPrice(error: unknown) {
  if (!error || typeof error !== "object") {
    return false;
  }

  const { code, param } = error as StripeErrorDetails;
  return (
    code === "resource_missing" &&
    typeof param === "string" &&
    checkoutLineItemPriceParam.test(param)
  );
}

function toProviderSession(
  session: Stripe.Checkout.Session,
): CheckoutProviderSession {
  return {
    customerId: typeof session.customer === "string" ? session.customer : null,
    expiresAt:
      typeof session.expires_at === "number"
        ? new Date(session.expires_at * 1000)
        : null,
    id: session.id,
    paymentStatus: session.payment_status,
    status: session.status,
    url: session.url
  };
}

function serializeCheckoutSession(
  input: CreateCheckoutProviderSession,
): Stripe.Checkout.SessionCreateParams {
  const lineItems = input.lines.map((line) => ({
    price: line.stripePriceId,
    quantity: line.quantity
  }));
  if (input.expiresAtSeconds !== undefined) {
    lineItems.sort((a, b) => {
      if (a.price !== b.price) return a.price < b.price ? -1 : 1;
      return a.quantity - b.quantity;
    });
  }

  return {
    cancel_url: input.cancelUrl,
    client_reference_id: input.orderId,
    customer_email: input.customerEmail,
    ...(input.expiresAtSeconds === undefined ? {} : { expires_at: input.expiresAtSeconds }),
    line_items: lineItems,
    metadata: { order_id: input.orderId },
    mode: "payment",
    payment_intent_data: {
      metadata: { order_id: input.orderId }
    },
    shipping_address_collection: {
      allowed_countries: ["US"]
    },
    success_url: input.successUrl
  };
}

export class StripeCheckoutProvider implements CheckoutProvider {
  readonly fingerprintGuestSession?: (input: CreateGuestCheckoutProviderSession) => string;

  constructor(private readonly stripe: Pick<Stripe, "checkout">, scope?: StripeCheckoutScope) {
    if (scope) {
      const { apiVersion, secretKey } = scope;
      this.fingerprintGuestSession = (input) => createHmac("sha256", secretKey)
        .update(JSON.stringify(["kapchi-guest-checkout-v1", apiVersion, serializeCheckoutSession(input)]))
        .digest("hex");
    }
  }

  async createSession(
    input: CreateCheckoutProviderSession,
    idempotencyKey: string,
  ) {
    try {
      const session = await this.stripe.checkout.sessions.create(
        serializeCheckoutSession(input),
        { idempotencyKey },
      );

      return toProviderSession(session);
    } catch (error) {
      if (isMissingCheckoutLineItemPrice(error)) {
        throw new CheckoutProviderPriceUnavailableError();
      }

      throw error;
    }
  }

  async retrieveSession(sessionId: string) {
    return toProviderSession(
      await this.stripe.checkout.sessions.retrieve(sessionId),
    );
  }
}
