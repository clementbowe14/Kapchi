import { timingSafeEqual } from "node:crypto";
import { safeErrorDetails } from "../../observability/safe-error.js";
import {
  CheckoutAlreadyCompleteError,
  CheckoutCartNotFoundError,
  CheckoutCatalogUnavailableError,
  CheckoutNeedsReviewError,
  CheckoutProviderError,
  CheckoutResumeUnavailableError,
  GuestCheckoutResumeRequiredError
} from "./checkout-errors.js";
import type {
  CheckoutEventFields,
  CheckoutEventName,
  CheckoutObserver
} from "./checkout-observer.js";
import {
  CheckoutProviderPriceUnavailableError,
  type CheckoutProvider,
  type CheckoutProviderSession
} from "./checkout-provider.js";
import type {
  CatalogUnavailableDisposition,
  CheckoutContact,
  CheckoutCartOwner,
  PolicyAssertion,
  CheckoutResult,
  CheckoutStatus,
  CheckoutStatusOwner,
  GuestCheckoutAttempt,
  GuestCheckoutAttemptSigner,
  GuestCheckoutBinding,
  GuestCheckoutOwner,
  GuestCheckoutReplayInput,
  PreparedCheckout
} from "./checkout-types.js";

type FirstGuestFailureGuard = "first_unbound_guest";
type ProviderOperation = "create" | "retrieve";

export interface CheckoutRepositoryPort {
  finalizeCheckout(
    orderId: string,
    session: {
      customerId: string | null;
      expiresAt: Date | null;
      sessionId: string;
    },
  ): Promise<void>;
  markCatalogUnavailable(orderId: string, guard?: FirstGuestFailureGuard): Promise<CatalogUnavailableDisposition>;
  markProviderFailure(orderId: string, guard?: FirstGuestFailureGuard): Promise<void>;
  findGuestCheckoutBinding(owner: GuestCheckoutOwner): Promise<GuestCheckoutBinding | null>;
  getGuestCheckoutReplay(owner: GuestCheckoutOwner): Promise<GuestCheckoutAttempt | null>;
  canResumeGuestCheckout(
    owner: GuestCheckoutOwner,
    binding: GuestCheckoutBinding,
    sessionExpiresAt?: Date | null,
  ): Promise<boolean>;
  getCheckoutStatus(
    context: CheckoutStatusOwner,
    checkoutSessionId: string,
  ): Promise<CheckoutStatus | null>;
  prepareCheckout(
    context: CheckoutCartOwner,
    contact: CheckoutContact,
    policyAssertion: PolicyAssertion,
    signAttempt?: GuestCheckoutAttemptSigner,
  ): Promise<PreparedCheckout>;
  retireTerminalCheckout(
    orderId: string,
    session: { expiresAt: Date | null; sessionId: string },
    reason: "provider_session_expired" | "provider_session_unusable",
  ): Promise<void>;
}

export type CheckoutRedirects = {
  cancelUrl: string;
  successUrl: string;
};

export interface Clock {
  now(): Date;
}

export type CheckoutServiceDependencies = {
  clock: Clock;
  observer: CheckoutObserver;
  provider: CheckoutProvider;
  redirects: CheckoutRedirects;
  repository: CheckoutRepositoryPort;
};

function sessionDisposition(session: CheckoutProviderSession, now: Date) {
  if (
    session.status === "complete" ||
    session.paymentStatus === "paid" ||
    session.paymentStatus === "no_payment_required"
  ) {
    return "complete" as const;
  }

  if (
    session.status === "expired" ||
    !session.expiresAt ||
    session.expiresAt.getTime() <= now.getTime()
  ) {
    return "expired" as const;
  }

  if (session.status === "open" && session.url) {
    return "reusable" as const;
  }

  return "unusable" as const;
}

function payableGuestSessionUrl(session: CheckoutProviderSession, now: Date) {
  if (session.status !== "open" || session.paymentStatus !== "unpaid" ||
      !session.expiresAt || !(session.expiresAt > now) || !session.url) return null;

  try {
    const url = new URL(session.url);
    return url.origin === "https://checkout.stripe.com" && !url.username && !url.password
      ? url.href : null;
  } catch {
    return null;
  }
}

function successUrlWithSessionId(successUrl: string) {
  if (successUrl.includes("{CHECKOUT_SESSION_ID}")) {
    return successUrl;
  }

  const fragmentIndex = successUrl.indexOf("#");
  const base = fragmentIndex === -1
    ? successUrl
    : successUrl.slice(0, fragmentIndex);
  const fragment = fragmentIndex === -1 ? "" : successUrl.slice(fragmentIndex);
  const separator = base.includes("?")
    ? base.endsWith("?") || base.endsWith("&")
      ? ""
      : "&"
    : "?";

  return `${base}${separator}checkout_session_id={CHECKOUT_SESSION_ID}${fragment}`;
}

const minimumGuestSessionLifetimeMs = 31 * 60 * 1000;

function matchingGuestFingerprint(expected: string, actual: string) {
  return /^[a-f0-9]{64}$/.test(expected) && /^[a-f0-9]{64}$/.test(actual) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}

function alreadyComplete(binding: GuestCheckoutBinding) {
  return new CheckoutAlreadyCompleteError({
    checkoutSessionId: binding.sessionId,
    orderId: binding.orderId,
    publicOrderNumber: binding.publicOrderNumber
  });
}

export class CheckoutService {
  private readonly clock: Clock;
  private readonly observer: CheckoutObserver;
  private readonly provider: CheckoutProvider;
  private readonly redirects: CheckoutRedirects;
  private readonly repository: CheckoutRepositoryPort;

  constructor(dependencies: CheckoutServiceDependencies) {
    this.clock = dependencies.clock;
    this.observer = dependencies.observer;
    this.provider = dependencies.provider;
    this.redirects = dependencies.redirects;
    this.repository = dependencies.repository;
  }

  async startCheckout(
    context: CheckoutCartOwner,
    contact: CheckoutContact,
    policyAssertion: PolicyAssertion,
  ): Promise<CheckoutResult> {
    let prepared;
    try {
      prepared = await this.prepareCheckout(context, contact, policyAssertion);
    } catch (error) {
      if (error instanceof GuestCheckoutResumeRequiredError && "sessionId" in context) {
        return this.resumeGuestCheckout(context);
      }
      throw error;
    }

    if ("sessionId" in context && (this.provider.fingerprintGuestSession || prepared.guestAttempt)) {
      if (prepared.existingStripeSessionId) {
        return this.resumeGuestCheckout(context);
      }
      if (!prepared.guestAttempt || prepared.reusedOrder ||
          prepared.guestAttempt.request.orderId !== prepared.orderId) {
        throw new CheckoutResumeUnavailableError();
      }
      return this.createGuestCheckout(context, prepared.guestAttempt, "first_unbound_guest");
    }

    let session = await this.requestProviderSession(prepared);
    let disposition = sessionDisposition(session, this.clock.now());

    if (prepared.existingStripeSessionId && disposition === "reusable") {
      this.observe("info", "checkout.provider.session_reused", {
        disposition,
        orderId: prepared.orderId,
        providerSessionId: session.id
      });
    }

    if (disposition === "complete") {
      if (!prepared.existingStripeSessionId) {
        await this.finalize(prepared.orderId, session);
      }
      this.observe("info", "checkout.session.terminal", {
        disposition,
        orderId: prepared.orderId,
        providerSessionId: session.id
      });
      throw new CheckoutAlreadyCompleteError({
        checkoutSessionId: session.id,
        orderId: prepared.orderId,
        publicOrderNumber: prepared.publicOrderNumber
      });
    }

    if ("sessionId" in context && !payableGuestSessionUrl(session, this.clock.now())) {
      // An unusable response is not proof that the provider cannot accept payment.
      await this.finalize(prepared.orderId, session);
      throw new CheckoutResumeUnavailableError();
    }

    if (disposition === "expired" || disposition === "unusable") {
      await this.retire(prepared.orderId, session, disposition);

      if (!prepared.existingStripeSessionId) {
        throw new CheckoutProviderError();
      }

      prepared = await this.prepareCheckout(context, contact, policyAssertion);
      session = await this.requestProviderSession(prepared);
      disposition = sessionDisposition(session, this.clock.now());

      if (disposition === "complete") {
        await this.finalize(prepared.orderId, session);
        this.observe("info", "checkout.session.terminal", {
          disposition,
          orderId: prepared.orderId,
          providerSessionId: session.id
        });
        throw new CheckoutAlreadyCompleteError({
          checkoutSessionId: session.id,
          orderId: prepared.orderId,
          publicOrderNumber: prepared.publicOrderNumber
        });
      }
      if (disposition !== "reusable") {
        await this.retire(prepared.orderId, session, disposition);
        throw new CheckoutProviderError();
      }
    }

    await this.finalize(prepared.orderId, session);
    this.observe("info", "checkout.succeeded", {
      orderId: prepared.orderId,
      providerSessionId: session.id
    });

    return {
      checkoutSessionId: session.id,
      orderId: prepared.orderId,
      paymentStatus: "checkout_started",
      publicOrderNumber: prepared.publicOrderNumber,
      url: session.url!
    };
  }

  async resumeGuestCheckout(owner: GuestCheckoutOwner): Promise<CheckoutResult> {
    let binding = await this.repository.findGuestCheckoutBinding(owner);
    if (binding) return this.retrieveGuestCheckout(owner, binding);

    if (this.provider.fingerprintGuestSession) {
      const attempt = await this.repository.getGuestCheckoutReplay(owner);
      if (attempt) return this.createGuestCheckout(owner, attempt, "guest_replay");

      // Another request may have finalized while we checked unbound eligibility.
      binding = await this.repository.findGuestCheckoutBinding(owner);
      if (binding) return this.retrieveGuestCheckout(owner, binding);
    }
    throw new CheckoutResumeUnavailableError();
  }

  private guestProviderInput(request: GuestCheckoutReplayInput) {
    return {
      ...request,
      cancelUrl: this.redirects.cancelUrl,
      successUrl: successUrlWithSessionId(this.redirects.successUrl)
    };
  }

  private async createGuestCheckout(
    owner: GuestCheckoutOwner,
    attempt: GuestCheckoutAttempt,
    mode: FirstGuestFailureGuard | "guest_replay",
  ): Promise<CheckoutResult> {
    const input = this.guestProviderInput(attempt.request);
    const { orderId, expiresAtSeconds } = input;
    const fields = { authMode: "guest", orderId, providerOperation: "create" } as const;

    const fingerprint = this.provider.fingerprintGuestSession?.(input);
    if (!fingerprint || !matchingGuestFingerprint(attempt.fingerprint, fingerprint) ||
        !Number.isSafeInteger(expiresAtSeconds)) {
      throw new CheckoutResumeUnavailableError();
    }
    if (!attempt.awaitingInitialResult) this.observe("info", "checkout.provider.requested", fields);
    const now = this.clock.now().getTime();
    if (!(now < attempt.retryUntil.getTime()) ||
        !(expiresAtSeconds * 1000 - now >= minimumGuestSessionLifetimeMs)) {
      throw new CheckoutResumeUnavailableError();
    }
    // Only a durably failed first request can be replayed. While it is in flight,
    // keep the customer's Resume action retryable without calling Stripe again.
    if (attempt.awaitingInitialResult) throw new CheckoutProviderError();

    let created: CheckoutProviderSession;
    try {
      created = await this.provider.createSession(input, `cart-checkout:${orderId}`);
    } catch (error) {
      return this.handleProviderFailure(orderId, "create", error, mode);
    }

    this.observe("info", "checkout.provider.succeeded", fields);
    if (!created.id) throw new CheckoutResumeUnavailableError();

    try {
      await this.finalize(orderId, created);
    } catch (error) {
      if (error instanceof CheckoutCartNotFoundError || error instanceof CheckoutNeedsReviewError) {
        const status = await this.repository.getCheckoutStatus(owner, created.id);
        if (status?.orderId === orderId &&
            ["paid", "partially_refunded", "refunded"].includes(status.paymentStatus)) {
          throw alreadyComplete({ orderId, publicOrderNumber: status.publicOrderNumber, sessionId: created.id });
        }
        throw new CheckoutResumeUnavailableError();
      }
      if (mode === "first_unbound_guest") {
        // The write may have committed even if its response was lost. The guard
        // leaves an already bound or settled order alone.
        try {
          await this.repository.markProviderFailure(orderId, mode);
        } catch (error) {
          this.observe("error", "checkout.persistence.failed", {
            ...safeErrorDetails(error), operation: "mark_provider_failure", orderId
          });
        }
      }
      throw new CheckoutProviderError();
    }

    const status = await this.repository.getCheckoutStatus(owner, created.id);
    if (status?.orderId !== orderId) throw new CheckoutResumeUnavailableError();
    return this.retrieveGuestCheckout(owner, {
      orderId,
      publicOrderNumber: status.publicOrderNumber,
      sessionId: created.id
    }, expiresAtSeconds);
  }

  private async retrieveGuestCheckout(
    owner: GuestCheckoutOwner,
    binding: GuestCheckoutBinding,
    expectedExpiresAtSeconds?: number,
  ): Promise<CheckoutResult> {
    let session: CheckoutProviderSession;
    try {
      session = await this.provider.retrieveSession(binding.sessionId);
    } catch (error) {
      this.observe("error", "checkout.provider.failed", {
        ...safeErrorDetails(error), orderId: binding.orderId, providerOperation: "retrieve"
      });
      throw new CheckoutProviderError();
    }

    if (session.id !== binding.sessionId) throw new CheckoutResumeUnavailableError();
    if (sessionDisposition(session, this.clock.now()) === "complete") {
      const status = await this.repository.getCheckoutStatus(owner, binding.sessionId);
      if (status?.orderId !== binding.orderId) throw new CheckoutResumeUnavailableError();
      throw alreadyComplete(binding);
    }

    const { expiresAt } = session;
    const url = payableGuestSessionUrl(session, this.clock.now());
    if (!url || !expiresAt ||
        (expectedExpiresAtSeconds !== undefined &&
          expiresAt.getTime() !== expectedExpiresAtSeconds * 1000) ||
        !await this.repository.canResumeGuestCheckout(owner, binding, expiresAt) ||
        !(expiresAt > this.clock.now())) {
      throw new CheckoutResumeUnavailableError();
    }
    this.observe("info", expectedExpiresAtSeconds === undefined ? "checkout.provider.session_reused" : "checkout.succeeded", {
      authMode: "guest", disposition: "reusable", orderId: binding.orderId, providerOperation: "retrieve"
    });
    return {
      checkoutSessionId: binding.sessionId,
      orderId: binding.orderId,
      paymentStatus: "checkout_started",
      publicOrderNumber: binding.publicOrderNumber,
      url
    };
  }

  private async prepareCheckout(
    context: CheckoutCartOwner,
    contact: CheckoutContact,
    policyAssertion: PolicyAssertion,
  ) {
    this.observe("info", "checkout.preparation.started");

    try {
      const fingerprintGuestSession = this.provider.fingerprintGuestSession?.bind(this.provider);
      const signAttempt: GuestCheckoutAttemptSigner | undefined =
        "sessionId" in context && fingerprintGuestSession
          ? (request) => fingerprintGuestSession(this.guestProviderInput(request))
          : undefined;
      const prepared = await this.repository.prepareCheckout(
        context,
        contact,
        policyAssertion,
        ...(signAttempt ? [signAttempt] as const : []),
      );
      this.observe("info", "checkout.preparation.succeeded", {
        cartId: prepared.cartId,
        cartRevision: prepared.cartRevision,
        cartStatus: prepared.cartStatus,
        existingProviderSession: Boolean(prepared.existingStripeSessionId),
        lineItemCount: prepared.lines.length,
        orderId: prepared.orderId,
        reusedOrder: prepared.reusedOrder
      });
      this.observe(
        "info",
        prepared.reusedOrder
          ? "checkout.policy.existing_order_reused"
          : "checkout.policy.persisted",
        {
          orderId: prepared.orderId,
          requestedBundleVersion: policyAssertion.bundleVersion,
          resultCode: prepared.reusedOrder
            ? "EXISTING_ASSERTION_REUSED"
            : "ASSERTION_PERSISTED",
          storedBundleVersion: prepared.policySnapshot.bundleVersion
        },
      );
      return prepared;
    } catch (error) {
      if (error instanceof GuestCheckoutResumeRequiredError) throw error;
      this.observe("error", "checkout.preparation.failed", {
        ...safeErrorDetails(error),
        operation: "prepare"
      });
      throw error;
    }
  }

  private async requestProviderSession(prepared: PreparedCheckout) {
    const providerOperation = prepared.existingStripeSessionId
      ? "retrieve"
      : "create";
    const fields = {
      orderId: prepared.orderId,
      providerOperation
    } as const;
    this.observe("info", "checkout.provider.requested", fields);

    try {
      const session = prepared.existingStripeSessionId
        ? await this.provider.retrieveSession(prepared.existingStripeSessionId)
        : await this.provider.createSession(
            {
              cancelUrl: this.redirects.cancelUrl,
              customerEmail: prepared.customerEmail,
              lines: prepared.lines,
              orderId: prepared.orderId,
              successUrl: successUrlWithSessionId(this.redirects.successUrl)
            },
            `cart-checkout:${prepared.orderId}`,
          );

      this.observe("info", "checkout.provider.succeeded", {
        ...fields,
        providerSessionId: session.id
      });
      return session;
    } catch (error) {
      return this.handleProviderFailure(prepared.orderId, providerOperation, error);
    }
  }

  private async handleProviderFailure(
    orderId: string,
    providerOperation: ProviderOperation,
    error: unknown,
    mode?: FirstGuestFailureGuard | "guest_replay",
  ): Promise<never> {
    const catalogUnavailable = error instanceof CheckoutProviderPriceUnavailableError;
    this.observe(
      "error",
      catalogUnavailable ? "checkout.catalog.unavailable" : "checkout.provider.failed",
      { orderId, providerOperation, ...safeErrorDetails(error) },
    );

    if (mode !== "guest_replay") {
      const guard: [FirstGuestFailureGuard?] = mode ? [mode] : [];
      const persistenceOperation = catalogUnavailable
        ? "mark_catalog_unavailable"
        : "mark_provider_failure";

      try {
        if (catalogUnavailable) {
          const disposition = await this.repository.markCatalogUnavailable(
            orderId,
            ...guard,
          );
          this.observe("warn", "checkout.catalog.retired", {
            cartId: disposition.cartId ?? undefined,
            cartStatus: disposition.cartStatus ?? undefined,
            orderId,
            resultCode: disposition.orderRetired
              ? "CATALOG_ORDER_RETIRED"
              : "CATALOG_ORDER_ALREADY_RETIRED"
          });
        } else {
          await this.repository.markProviderFailure(orderId, ...guard);
        }
      } catch (persistenceError) {
        this.observe("error", "checkout.persistence.failed", {
          ...safeErrorDetails(persistenceError),
          operation: persistenceOperation,
          orderId
        });
        throw persistenceError;
      }
    }

    if (catalogUnavailable) throw new CheckoutCatalogUnavailableError();
    throw new CheckoutProviderError();
  }

  private async retire(
    orderId: string,
    session: CheckoutProviderSession,
    disposition: "expired" | "unusable",
  ) {
    try {
      await this.repository.retireTerminalCheckout(
        orderId,
        {
          expiresAt: session.expiresAt,
          sessionId: session.id
        },
        disposition === "expired"
          ? "provider_session_expired"
          : "provider_session_unusable",
      );
    } catch (error) {
      this.observe("error", "checkout.persistence.failed", {
        ...safeErrorDetails(error),
        operation: "retire",
        orderId,
        providerSessionId: session.id
      });
      throw error;
    }

    this.observe("warn", "checkout.session.terminal", {
      disposition,
      orderId,
      providerSessionId: session.id
    });
  }

  private async finalize(orderId: string, session: CheckoutProviderSession) {
    try {
      await this.repository.finalizeCheckout(orderId, {
        customerId: session.customerId,
        expiresAt: session.expiresAt,
        sessionId: session.id
      });
    } catch (error) {
      this.observe("error", "checkout.persistence.failed", {
        ...safeErrorDetails(error),
        operation: "finalize",
        orderId,
        providerSessionId: session.id
      });
      throw error;
    }
  }

  private observe(
    level: "error" | "info" | "warn",
    event: CheckoutEventName,
    fields?: CheckoutEventFields,
  ) {
    try {
      this.observer[level](event, fields);
    } catch {
      // Diagnostics must never change checkout behavior.
    }
  }
}
