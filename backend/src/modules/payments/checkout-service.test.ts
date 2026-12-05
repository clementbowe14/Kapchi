import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CheckoutProviderPriceUnavailableError,
  StripeCheckoutProvider,
  type CheckoutProvider,
  type CheckoutProviderSession
} from "./checkout-provider.js";
import {
  CheckoutService,
  type CheckoutRepositoryPort,
  type CheckoutServiceDependencies
} from "./checkout-service.js";
import {
  CheckoutCartNotFoundError,
  CheckoutNeedsReviewError,
  CheckoutPolicyVersionStaleError,
  GuestCheckoutResumeRequiredError
} from "./checkout-errors.js";
import type {
  GuestCheckoutAttempt,
  GuestCheckoutReplayInput
} from "./checkout-types.js";
import { activePolicyBundle } from "../policies/policy-contract.js";

const orderId = "2db9f8e1-d0f0-4b39-b521-1ab59db038c8";
const replacementOrderId = "7ad85754-c339-4214-af6e-519eabc38501";
const context = {
  cartId: "53fcaccc-1baa-4072-abbb-c51d20f3588b",
  sessionId: "valid_session_id_abcdefghijklmnopqrstuvwxyz123456789"
};
const accountContext = { cartId: context.cartId, authSubject: "user_checkout_test" };
const resumeContext = { ...context, expectedRevision: 3 };
const guestBinding = {
  orderId,
  publicOrderNumber: "KAP-2DB9F8E1D0F0",
  sessionId: "cs_test_123"
};
const contact = {
  customerEmail: "customer@example.com",
  customerPhone: null,
  preferredContactMethod: "email" as const
};
const policyAssertion = {
  bundleVersion: "2026-11-03.1",
  returnsAcknowledged: true as const,
  termsAgreed: true as const
};
const policySnapshot = {
  bundleVersion: policyAssertion.bundleVersion,
  checkoutStatement: {
    digest: "5".repeat(64),
    version: policyAssertion.bundleVersion
  },
  documents: [],
  effectiveDate: "2026-11-03",
  schemaVersion: 1 as const,
  statementSubmittedAt: "2026-11-03T12:00:00.000Z"
};
const redirects = {
  cancelUrl: "https://kapchi.test/cart",
  successUrl: "https://kapchi.test/orders"
};
const now = new Date("2026-08-01T12:00:00.000Z");
const expiresAt = new Date("2026-08-01T13:00:00.000Z");
const retryUntil = new Date("2026-08-01T12:15:00.000Z");
const guestReplayRequest: GuestCheckoutReplayInput = {
  customerEmail: contact.customerEmail,
  expiresAtSeconds: expiresAt.getTime() / 1000,
  lines: [{ quantity: 2, stripePriceId: "price_test_stole" }],
  orderId
};
const ownedStatus = {
  orderId,
  paymentStatus: "checkout_started",
  policySnapshot,
  publicOrderNumber: guestBinding.publicOrderNumber
};

function preparedCheckout(
  id = orderId,
  existingStripeSessionId: string | null = null,
) {
  return {
    cartId: context.cartId,
    cartRevision: 3,
    cartStatus: "active" as const,
    customerEmail: contact.customerEmail,
    existingStripeSessionId,
    lines: [
      {
        currency: "usd",
        orderItemId: "5863e978-6764-41f4-96bd-ea2337d11204",
        quantity: 2,
        stripePriceId: "price_test_stole"
      }
    ],
    orderId: id,
    policySnapshot,
    publicOrderNumber: `KAP-${id.replace(/-/g, "").slice(0, 12).toUpperCase()}`,
    reusedOrder: existingStripeSessionId !== null
  };
}

function createRepository(
  existingStripeSessionId: string | null = null,
) {
  return {
    canResumeGuestCheckout: vi.fn(),
    finalizeCheckout: vi.fn(),
    findGuestCheckoutBinding: vi.fn(),
    getGuestCheckoutReplay: vi.fn(),
    getCheckoutStatus: vi.fn(),
    markCatalogUnavailable: vi.fn(async () => ({
      cartId: context.cartId,
      cartStatus: "active" as const,
      orderRetired: true
    })),
    markProviderFailure: vi.fn(),
    prepareCheckout: vi.fn<CheckoutRepositoryPort["prepareCheckout"]>(async () =>
      preparedCheckout(orderId, existingStripeSessionId),
    ),
    retireTerminalCheckout: vi.fn()
  };
}

function providerSession(
  overrides: Partial<CheckoutProviderSession> = {},
): CheckoutProviderSession {
  return {
    customerId: "cus_test_123",
    expiresAt,
    id: "cs_test_123",
    paymentStatus: "unpaid",
    status: "open",
    url: "https://checkout.stripe.com/c/pay/cs_test_123",
    ...overrides
  };
}

function createObserver() {
  return {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn()
  };
}

describe("CheckoutService", () => {
  const createSession = vi.fn();
  const retrieveSession = vi.fn();

  beforeEach(() => {
    createSession.mockReset();
    retrieveSession.mockReset();
  });

  function createService(
    overrides: Partial<CheckoutServiceDependencies> = {},
  ) {
    const repository = overrides.repository ?? createRepository();
    const observer = overrides.observer ?? createObserver();
    const provider: CheckoutProvider = overrides.provider ?? {
      createSession,
      retrieveSession
    };
    const service = new CheckoutService({
      clock: overrides.clock ?? { now: () => now },
      observer,
      provider,
      redirects: overrides.redirects ?? redirects,
      repository
    });

    return { observer, provider, repository, service };
  }

  function signedGuestCheckout(request = guestReplayRequest) {
    const { fingerprintGuestSession } = new StripeCheckoutProvider({} as never, {
      apiVersion: "2026-02-25.clover",
      secretKey: "sk_test_checkout_scope"
    });
    const provider: CheckoutProvider = { createSession, fingerprintGuestSession, retrieveSession };
    const repository = createRepository();
    const input = {
      ...request,
      ...redirects,
      successUrl: `${redirects.successUrl}?checkout_session_id={CHECKOUT_SESSION_ID}`
    };
    const attempt: GuestCheckoutAttempt = {
      fingerprint: fingerprintGuestSession!(input),
      request,
      retryUntil
    };
    repository.prepareCheckout.mockImplementation(async (_owner, _contact, _policy, signAttempt) => ({
      ...preparedCheckout(),
      guestAttempt: { ...attempt, fingerprint: signAttempt!(request) }
    }));
    repository.getGuestCheckoutReplay.mockResolvedValue(attempt);
    repository.getCheckoutStatus.mockResolvedValue(ownedStatus);
    repository.canResumeGuestCheckout.mockResolvedValue(true);
    createSession.mockResolvedValue(providerSession());
    retrieveSession.mockResolvedValue(providerSession());
    return { attempt, input, provider, repository };
  }

  it("does not call Stripe when repository policy validation rejects checkout", async () => {
    const repository = createRepository();
    repository.prepareCheckout.mockRejectedValue(
      new CheckoutPolicyVersionStaleError("2026-10-01.1", activePolicyBundle),
    );
    const { service } = createService({ repository });

    await expect(
      service.startCheckout(context, contact, {
        ...policyAssertion,
        bundleVersion: "2026-10-01.1"
      }),
    ).rejects.toMatchObject({ name: "CheckoutPolicyVersionStaleError" });
    expect(createSession).not.toHaveBeenCalled();
    expect(retrieveSession).not.toHaveBeenCalled();
    expect(repository.finalizeCheckout).not.toHaveBeenCalled();
  });

  it("uses injected redirects and durable identity for provider creation", async () => {
    const repository = createRepository();
    const observer = createObserver();
    createSession.mockResolvedValue(providerSession());
    const { service } = createService({ observer, repository });

    const result = await service.startCheckout(context, contact, policyAssertion);

    expect(result).toEqual({
      checkoutSessionId: "cs_test_123",
      orderId,
      paymentStatus: "checkout_started",
      publicOrderNumber: "KAP-2DB9F8E1D0F0",
      url: "https://checkout.stripe.com/c/pay/cs_test_123"
    });
    expect(createSession).toHaveBeenCalledWith(
      {
        cancelUrl: "https://kapchi.test/cart",
        customerEmail: "customer@example.com",
        lines: [
          expect.objectContaining({
            quantity: 2,
            stripePriceId: "price_test_stole"
          })
        ],
        orderId,
        successUrl:
          "https://kapchi.test/orders?checkout_session_id={CHECKOUT_SESSION_ID}"
      },
      `cart-checkout:${orderId}`,
    );
    expect(repository.finalizeCheckout).toHaveBeenCalledWith(orderId, {
      customerId: "cus_test_123",
      expiresAt: new Date("2026-08-01T13:00:00.000Z"),
      sessionId: "cs_test_123"
    });
    expect(observer.info).toHaveBeenCalledWith("checkout.succeeded", {
      orderId,
      providerSessionId: "cs_test_123"
    });
  });

  it("retrieves and observes a reusable existing provider session", async () => {
    const repository = createRepository("cs_test_123");
    const observer = createObserver();
    retrieveSession.mockResolvedValue(providerSession());
    const { service } = createService({ observer, repository });

    const result = await service.startCheckout(accountContext, contact, policyAssertion);

    expect(retrieveSession).toHaveBeenCalledWith("cs_test_123");
    expect(createSession).not.toHaveBeenCalled();
    expect(result.publicOrderNumber).toBe("KAP-2DB9F8E1D0F0");
    expect(observer.info).toHaveBeenCalledWith(
      "checkout.provider.session_reused",
      {
        disposition: "reusable",
        orderId,
        providerSessionId: "cs_test_123"
      },
    );
  });

  it("uses the injected clock to retire an expired session and replace it", async () => {
    const repository = createRepository("cs_test_expired");
    repository.prepareCheckout
      .mockResolvedValueOnce(preparedCheckout(orderId, "cs_test_expired"))
      .mockResolvedValueOnce(preparedCheckout(replacementOrderId));
    retrieveSession.mockResolvedValue(
      providerSession({
        expiresAt: new Date("2026-08-01T12:30:00.000Z"),
        id: "cs_test_expired"
      }),
    );
    createSession.mockResolvedValue(
      providerSession({ id: "cs_test_replacement" }),
    );
    const { service } = createService({
      clock: { now: () => new Date("2026-08-01T12:45:00.000Z") },
      repository
    });

    const result = await service.startCheckout(accountContext, contact, policyAssertion);

    expect(repository.retireTerminalCheckout).toHaveBeenCalledWith(
      orderId,
      expect.objectContaining({ sessionId: "cs_test_expired" }),
      "provider_session_expired",
    );
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: replacementOrderId }),
      `cart-checkout:${replacementOrderId}`,
    );
    expect(result.orderId).toBe(replacementOrderId);
  });

  it("does not replace a complete or paid provider session", async () => {
    const repository = createRepository("cs_test_complete");
    retrieveSession.mockResolvedValue(
      providerSession({
        id: "cs_test_complete",
        paymentStatus: "paid",
        status: "complete",
        url: null
      }),
    );
    const { service } = createService({ repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({
      checkoutSessionId: "cs_test_complete",
      name: "CheckoutAlreadyCompleteError",
      orderId,
      publicOrderNumber: "KAP-2DB9F8E1D0F0"
    });
    expect(repository.retireTerminalCheckout).not.toHaveBeenCalled();
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it("binds a newly created guest session that has no reusable URL without replacing it", async () => {
    const repository = createRepository();
    createSession.mockResolvedValue(providerSession({ url: null }));
    const { service } = createService({ repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({
      code: "CHECKOUT_RESUME_UNAVAILABLE"
    });
    expect(repository.finalizeCheckout).toHaveBeenCalledWith(
      orderId,
      expect.objectContaining({ sessionId: "cs_test_123" }),
    );
    expect(repository.retireTerminalCheckout).not.toHaveBeenCalled();
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
  });

  it("only retrieves the original session even across concurrent resume requests", async () => {
    const repository = createRepository();
    repository.findGuestCheckoutBinding.mockResolvedValue(guestBinding);
    repository.canResumeGuestCheckout.mockResolvedValue(true);
    retrieveSession.mockResolvedValue(providerSession());
    const { service } = createService({ repository });

    const results = await Promise.all([
      service.resumeGuestCheckout(resumeContext),
      service.resumeGuestCheckout(resumeContext)
    ]);

    expect(results[0]).toEqual(results[1]);
    expect(results[0]).toMatchObject({ checkoutSessionId: guestBinding.sessionId, orderId });
    expect(retrieveSession.mock.calls).toEqual([[guestBinding.sessionId], [guestBinding.sessionId]]);
    expect(repository.canResumeGuestCheckout).toHaveBeenCalledWith(resumeContext, guestBinding, expiresAt);
    for (const mutation of [
      createSession, repository.prepareCheckout, repository.finalizeCheckout,
      repository.retireTerminalCheckout, repository.markProviderFailure
    ]) expect(mutation).not.toHaveBeenCalled();
  });

  it.each([
    { status: "expired" },
    { expiresAt: now },
    { url: null },
    { url: "https://checkout.stripe.com.evil.example/c/pay" },
    { id: "cs_test_wrong" }
  ] satisfies Partial<CheckoutProviderSession>[])(
    "rejects a guest session which cannot be safely resumed: %j",
    async (overrides) => {
      const repository = createRepository();
      repository.findGuestCheckoutBinding.mockResolvedValue(guestBinding);
      retrieveSession.mockResolvedValue(providerSession(overrides));
      const { service } = createService({ repository });

      await expect(service.resumeGuestCheckout(resumeContext)).rejects.toMatchObject({
        code: "CHECKOUT_RESUME_UNAVAILABLE"
      });
      expect(repository.canResumeGuestCheckout).not.toHaveBeenCalled();
      expect(repository.retireTerminalCheckout).not.toHaveBeenCalled();
      expect(createSession).not.toHaveBeenCalled();
    },
  );

  it("does not release the Stripe URL when eligibility changes during retrieval", async () => {
    const repository = createRepository();
    repository.findGuestCheckoutBinding.mockResolvedValue(guestBinding);
    repository.canResumeGuestCheckout.mockResolvedValue(false);
    retrieveSession.mockResolvedValue(providerSession());
    const { service } = createService({ repository });

    await expect(service.resumeGuestCheckout(resumeContext)).rejects.toMatchObject({
      code: "CHECKOUT_RESUME_UNAVAILABLE"
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("does not replace a bound guest session on a Stripe retrieval failure", async () => {
    const repository = createRepository();
    const observer = createObserver();
    repository.findGuestCheckoutBinding.mockResolvedValue(guestBinding);
    retrieveSession.mockRejectedValue(new Error("private provider diagnostics"));
    const { service } = createService({ observer, repository });

    await expect(service.resumeGuestCheckout(resumeContext)).rejects.toMatchObject({
      name: "CheckoutProviderError"
    });
    expect(observer.error).toHaveBeenCalledWith("checkout.provider.failed", {
      errorType: "Error", orderId, providerOperation: "retrieve"
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
  });

  it.each([
    { status: "complete" }, { paymentStatus: "paid", status: "open" }
  ] satisfies Partial<CheckoutProviderSession>[])(
    "routes a completed or paid session to confirmation: %j", async (overrides) => {
    const repository = createRepository();
    repository.findGuestCheckoutBinding.mockResolvedValue(guestBinding);
      repository.getCheckoutStatus.mockResolvedValue(ownedStatus);
    retrieveSession.mockResolvedValue(providerSession({ ...overrides, url: null }));
    const { service } = createService({ repository });

    await expect(service.resumeGuestCheckout(resumeContext)).rejects.toMatchObject({
      name: "CheckoutAlreadyCompleteError",
      checkoutSessionId: guestBinding.sessionId,
      orderId
    });
    expect(repository.canResumeGuestCheckout).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it("stops a legacy start after the cart becomes pending if no durable session is bound", async () => {
    const repository = createRepository();
    repository.prepareCheckout.mockRejectedValue(new GuestCheckoutResumeRequiredError());
    repository.findGuestCheckoutBinding.mockResolvedValue(null);
    const { service } = createService({ repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({
      code: "CHECKOUT_RESUME_UNAVAILABLE"
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it("fails closed when a signed guest preparation does not return a marker", async () => {
    const { provider, repository } = signedGuestCheckout();
    repository.prepareCheckout.mockResolvedValue(preparedCheckout());
    const { service } = createService({ provider, repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({
      code: "CHECKOUT_RESUME_UNAVAILABLE"
    });
    expect(repository.prepareCheckout).toHaveBeenCalledWith(context, contact, policyAssertion, expect.any(Function));
    expect(createSession).not.toHaveBeenCalled();
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
  });

  it("does not use the guest signer for signed-in checkout, even with a scoped provider", async () => {
    const { provider, repository } = signedGuestCheckout();
    repository.prepareCheckout.mockResolvedValue(preparedCheckout());
    const { service } = createService({ provider, repository });

    await expect(service.startCheckout(accountContext, contact, policyAssertion)).resolves.toMatchObject({ orderId });
    expect(repository.prepareCheckout).toHaveBeenCalledWith(accountContext, contact, policyAssertion);
    expect(createSession.mock.calls[0][0]).not.toHaveProperty("expiresAtSeconds");
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it.each(["initial", "resume", "legacy retry"] as const)(
    "binds, then checks fresh Stripe and repository state for the %s guest create", async (entry) => {
      const { input, provider, repository } = signedGuestCheckout();
      const { service } = createService({ provider, repository });
      const changedContact = { ...contact, customerEmail: "not-the-original@example.com" };
      if (entry === "legacy retry") {
        repository.prepareCheckout.mockRejectedValue(new GuestCheckoutResumeRequiredError());
      }
      createSession.mockResolvedValue(providerSession({ url: "https://checkout.stripe.com/c/pay/stale" }));
      retrieveSession.mockResolvedValue(providerSession({ url: "https://checkout.stripe.com/c/pay/fresh" }));

      const result = entry === "resume"
        ? await service.resumeGuestCheckout(context)
        : await service.startCheckout(context, entry === "initial" ? contact : changedContact, policyAssertion);

      expect(createSession).toHaveBeenCalledExactlyOnceWith(input, `cart-checkout:${orderId}`);
      expect(repository.finalizeCheckout).toHaveBeenCalledExactlyOnceWith(orderId, {
        customerId: "cus_test_123", expiresAt, sessionId: guestBinding.sessionId
      });
      expect(retrieveSession).toHaveBeenCalledExactlyOnceWith(guestBinding.sessionId);
      expect(repository.finalizeCheckout.mock.invocationCallOrder[0]).toBeLessThan(retrieveSession.mock.invocationCallOrder[0]);
      expect(repository.canResumeGuestCheckout.mock.invocationCallOrder[0]).toBeGreaterThan(retrieveSession.mock.invocationCallOrder[0]);
      expect(repository.canResumeGuestCheckout).toHaveBeenCalledWith(context, guestBinding, expiresAt);
      expect(result).toMatchObject({ checkoutSessionId: guestBinding.sessionId, url: "https://checkout.stripe.com/c/pay/fresh" });
    },
  );

  it.each([
    { nowAtCheck: retryUntil, expiry: expiresAt },
    { nowAtCheck: new Date("2026-08-01T12:05:00.001Z"), expiry: new Date("2026-08-01T12:36:00Z") }
  ])("checks both send deadlines for first create and replay: %j", async ({ nowAtCheck, expiry }) => {
    for (const replay of [false, true]) {
      const { provider, repository } = signedGuestCheckout({ ...guestReplayRequest, expiresAtSeconds: expiry.getTime() / 1000 });
      const observer = createObserver();
      let currentTime = now;
      observer.info.mockImplementation((event: string) => {
        if (event === "checkout.provider.requested") currentTime = nowAtCheck;
      });
      const { service } = createService({ clock: { now: () => currentTime }, observer, provider, repository });
      const result = replay
        ? service.resumeGuestCheckout(context)
        : service.startCheckout(context, contact, policyAssertion);

      await expect(result).rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
      expect(createSession).not.toHaveBeenCalled();
      expect(repository.markProviderFailure).not.toHaveBeenCalled();
    }
  });

  it("does not replay a signed request when the effective redirect changes", async () => {
    const { provider, repository } = signedGuestCheckout();
    const { service } = createService({
      provider,
      redirects: { ...redirects, successUrl: "https://kapchi.test/new-confirmation" },
      repository
    });

    await expect(service.resumeGuestCheckout(context)).rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
    expect(createSession).not.toHaveBeenCalled();
  });

  it.each([
    { error: new Error("private provider timeout"), mark: "markProviderFailure", name: "CheckoutProviderError" },
    { error: new CheckoutProviderPriceUnavailableError(), mark: "markCatalogUnavailable", name: "CheckoutCatalogUnavailableError" }
  ] as const)("guards only the initial guest write on $name", async ({ error, mark, name }) => {
    const { provider, repository } = signedGuestCheckout();
    createSession.mockRejectedValue(error);
    const { service } = createService({ provider, repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({ name });
    expect(repository[mark]).toHaveBeenCalledExactlyOnceWith(orderId, "first_unbound_guest");
    repository[mark].mockClear();

    await expect(service.resumeGuestCheckout(context)).rejects.toMatchObject({ name });
    expect(repository.markCatalogUnavailable).not.toHaveBeenCalled();
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
    expect(repository.retireTerminalCheckout).not.toHaveBeenCalled();
    expect(repository.finalizeCheckout).not.toHaveBeenCalled();
  });

  it("ignores a cached open create result when the fresh bound session is complete", async () => {
    const { provider, repository } = signedGuestCheckout();
    retrieveSession.mockResolvedValue(providerSession({ status: "complete", url: null }));
    const { service } = createService({ provider, repository });

    await expect(service.resumeGuestCheckout(context)).rejects.toMatchObject({
      checkoutSessionId: guestBinding.sessionId, name: "CheckoutAlreadyCompleteError", orderId
    });
    expect(repository.canResumeGuestCheckout).not.toHaveBeenCalled();
  });

  it("keeps an already-bound guest resume retrieve-only after the create cutoff", async () => {
    const { provider, repository } = signedGuestCheckout();
    repository.findGuestCheckoutBinding.mockResolvedValue(guestBinding);
    const { service } = createService({ clock: { now: () => retryUntil }, provider, repository });

    await expect(service.resumeGuestCheckout(context)).resolves.toMatchObject({ checkoutSessionId: guestBinding.sessionId });
    expect(repository.getGuestCheckoutReplay).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(repository.finalizeCheckout).not.toHaveBeenCalled();
    expect(repository.canResumeGuestCheckout).toHaveBeenCalledWith(context, guestBinding, expiresAt);
  });

  it("refuses a freshly retrieved guest session if its expiration differs from the signed request", async () => {
    const { provider, repository } = signedGuestCheckout();
    retrieveSession.mockResolvedValue(providerSession({ expiresAt: new Date(expiresAt.getTime() + 1000) }));
    const { service } = createService({ provider, repository });

    await expect(service.resumeGuestCheckout(context)).rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
    expect(repository.finalizeCheckout).toHaveBeenCalled();
    expect(repository.canResumeGuestCheckout).not.toHaveBeenCalled();
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
  });

  it("only offers confirmation for the exact owned binding after a settlement race", async () => {
    const { provider, repository } = signedGuestCheckout();
    repository.finalizeCheckout.mockRejectedValue(new CheckoutCartNotFoundError());
    repository.getCheckoutStatus
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...ownedStatus, paymentStatus: "paid" });
    const { service } = createService({ provider, repository });

    await expect(service.resumeGuestCheckout(context)).rejects.toMatchObject({ code: "CHECKOUT_RESUME_UNAVAILABLE" });
    await expect(service.resumeGuestCheckout(context)).rejects.toMatchObject({
      checkoutSessionId: guestBinding.sessionId, name: "CheckoutAlreadyCompleteError", orderId
    });
    expect(repository.getCheckoutStatus).toHaveBeenCalledWith(context, guestBinding.sessionId);
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it.each([
    { error: new CheckoutNeedsReviewError("another session is already bound"), name: "CheckoutResumeUnavailableError" },
    { error: new Error("the database is unavailable"), name: "CheckoutProviderError" }
  ])("does not return a payable URL when binding fails with $name", async ({ error, name }) => {
    const { provider, repository } = signedGuestCheckout();
    repository.finalizeCheckout.mockRejectedValue(error);
    repository.getCheckoutStatus.mockResolvedValue(null);
    const { service } = createService({ provider, repository });

    await expect(service.resumeGuestCheckout(context)).rejects.toMatchObject({ name });
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it("marks provider failure and observes only safe error details", async () => {
    const repository = createRepository();
    const observer = createObserver();
    createSession.mockRejectedValue(
      new Error("sk_test_secret provider outage for customer@example.com"),
    );
    const { service } = createService({ observer, repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({
      message: "Unable to start checkout. Please try again.",
      name: "CheckoutProviderError"
    });
    expect(repository.markProviderFailure).toHaveBeenCalledWith(orderId);
    expect(repository.markCatalogUnavailable).not.toHaveBeenCalled();
    expect(repository.retireTerminalCheckout).not.toHaveBeenCalled();
    expect(observer.error).toHaveBeenCalledWith("checkout.provider.failed", {
      errorType: "Error",
      orderId,
      providerOperation: "create"
    });
    expect(JSON.stringify(observer.error.mock.calls)).not.toContain("sk_test_secret");
    expect(JSON.stringify(observer.error.mock.calls)).not.toContain(
      "customer@example.com",
    );
  });

  it("converts a missing line item Price into a safe catalog failure", async () => {
    const repository = createRepository();
    const observer = createObserver();
    createSession.mockRejectedValue(
      new CheckoutProviderPriceUnavailableError(),
    );
    const { service } = createService({ observer, repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({
      code: "CHECKOUT_CATALOG_UNAVAILABLE",
      message:
        "Checkout is unavailable for one or more items. Please contact Kapchi support.",
      name: "CheckoutCatalogUnavailableError"
    });
    expect(repository.markCatalogUnavailable).toHaveBeenCalledWith(orderId);
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
    expect(repository.retireTerminalCheckout).not.toHaveBeenCalled();
    expect(observer.error).toHaveBeenCalledWith(
      "checkout.catalog.unavailable",
      {
        errorCode: "resource_missing",
        errorType: "CheckoutProviderPriceUnavailableError",
        orderId,
        providerOperation: "create"
      },
    );
    expect(observer.warn).toHaveBeenCalledWith("checkout.catalog.retired", {
      cartId: context.cartId,
      cartStatus: "active",
      orderId,
      resultCode: "CATALOG_ORDER_RETIRED"
    });
    const observed = JSON.stringify(observer.error.mock.calls);
    expect(observed).not.toContain(contact.customerEmail);
    expect(observed).not.toContain("price_test_stole");
    expect(observed).not.toContain("checkout.stripe.com");
  });

  it("reports catalog marker persistence failures without leaking details", async () => {
    const repository = createRepository();
    const observer = createObserver();
    const persistenceError = Object.assign(
      new Error("postgres://private-catalog-host"),
      { code: "40001" },
    );
    createSession.mockRejectedValue(
      new CheckoutProviderPriceUnavailableError(),
    );
    repository.markCatalogUnavailable.mockRejectedValue(persistenceError);
    const { service } = createService({ observer, repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toBe(
      persistenceError,
    );
    expect(repository.markProviderFailure).not.toHaveBeenCalled();
    expect(observer.error).toHaveBeenCalledWith("checkout.persistence.failed", {
      errorCode: "40001",
      errorType: "Error",
      operation: "mark_catalog_unavailable",
      orderId
    });
    expect(JSON.stringify(observer.error.mock.calls)).not.toContain(
      "private-catalog-host",
    );
  });

  it("reports persistence failure while recording provider recovery", async () => {
    const repository = createRepository();
    const observer = createObserver();
    createSession.mockRejectedValue(new Error("provider timeout"));
    repository.markProviderFailure.mockRejectedValue(
      Object.assign(new Error("postgres://private-host"), {
        code: "ECONNRESET"
      }),
    );
    const { service } = createService({ observer, repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({
      code: "ECONNRESET"
    });
    expect(observer.error).toHaveBeenCalledWith("checkout.persistence.failed", {
      errorCode: "ECONNRESET",
      errorType: "Error",
      operation: "mark_provider_failure",
      orderId
    });
    expect(JSON.stringify(observer.error.mock.calls)).not.toContain("private-host");
  });

  it("reports finalization failures without logging database messages", async () => {
    const repository = createRepository();
    const observer = createObserver();
    const databaseError = Object.assign(
      new Error("database password private-value"),
      { code: "40001" },
    );
    repository.finalizeCheckout.mockRejectedValue(databaseError);
    createSession.mockResolvedValue(providerSession());
    const { service } = createService({ observer, repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toBe(
      databaseError,
    );
    expect(observer.error).toHaveBeenCalledWith("checkout.persistence.failed", {
      errorCode: "40001",
      errorType: "Error",
      operation: "finalize",
      orderId,
      providerSessionId: "cs_test_123"
    });
    expect(JSON.stringify(observer.error.mock.calls)).not.toContain(
      "private-value",
    );
  });

  it("retries provider timeouts with the same idempotency identity", async () => {
    const repository = createRepository();
    createSession
      .mockRejectedValueOnce(new Error("provider timeout"))
      .mockResolvedValueOnce(providerSession());
    const { service } = createService({ repository });

    await expect(service.startCheckout(context, contact, policyAssertion)).rejects.toMatchObject({
      name: "CheckoutProviderError"
    });
    await expect(service.startCheckout(context, contact, policyAssertion)).resolves.toMatchObject({
      orderId
    });
    expect(createSession.mock.calls[0][1]).toBe(`cart-checkout:${orderId}`);
    expect(createSession.mock.calls[1][1]).toBe(`cart-checkout:${orderId}`);
  });
});
