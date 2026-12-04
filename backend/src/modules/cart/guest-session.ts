import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../../config/index.js";
import { safeErrorDetails } from "../../observability/safe-error.js";
import { CartClaimConflictError } from "./claim-errors.js";
import { CartCheckoutStartedError } from "./errors.js";

export const GUEST_SESSION_COOKIE = "session_id";
export const GUEST_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
export const MAX_GUEST_SESSION_RECORD_BYTES = 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_GUEST_CART_ITEMS = 100;
export const MAX_CART_SUBTOTAL_CENTS = 2_147_483_647;
type CookieNodeEnv = typeof config.app.nodeEnv;

type GuestSession = {
  cartId: string;
  createdAt: string;
};

export type GuestCartValidationStatus =
  | "valid"
  | "invalid"
  | "needs_reprice"
  | "unavailable";

export type GuestCartCustomizationSummary = {
  fontOptionId: string | null;
  line1: string;
  line2: string;
  imageAssetId: string | null;
  trimOptionId: string | null;
};

export type GuestCartDisplayItem = {
  cartItemId: string;
  listingId: string;
  listingSlug: string;
  title: string;
  quantity: number;
  unitAmountCents: number;
  currency: string;
  fabricId: string | null;
  customizationSetId: string;
  listingPriceVariantId: string;
  productionEstimate: {
    maximumBusinessDays: number;
    minimumBusinessDays: number;
    priorityCode: string;
    priorityLabel: string;
    qualifier: string;
  } | null;
  customizationSummary: GuestCartCustomizationSummary;
  validationStatus: GuestCartValidationStatus;
};

export type GuestCartContext = {
  cartId: string;
  sessionId: string;
};

export type GuestCartReadContext = GuestCartContext & {
  checkoutStarted: boolean;
  checkoutPending: boolean;
};

const SETTLED_PAYMENT_STATUSES_SQL = "('paid', 'partially_refunded', 'refunded')";
const CHECKOUT_CART_STATUSES_SQL = "('checkout_started', 'converted')";

// Both the cookie lookup and the cart snapshot use the same order eligibility.
// The caller checks the status (and, for display, the expiration) of carts c.
export const GUEST_CART_PENDING_ORDER_SQL = `
  exists (
    select 1 from orders o
    where o.cart_id = c.id
      and o.status = 'pending_payment'
      and o.payment_status in ('unpaid', 'checkout_started', 'failed')
  )
  and not exists (
    select 1 from orders o
    where o.cart_id = c.id
      and o.payment_status in ${SETTLED_PAYMENT_STATUSES_SQL}
  )
`;

export function hashSessionId(sessionId: string) {
  return createHash("sha256").update(sessionId).digest("hex");
}

export function buildGuestSessionKey(sessionId: string) {
  return `guest_session:${hashSessionId(sessionId)}`;
}

export function buildGuestCartItemsKey(cartId: string) {
  return `guest_cart:${cartId}:items`;
}

function generateSessionId() {
  return randomBytes(32).toString("base64url");
}

function isValidSessionId(sessionId: string | undefined): sessionId is string {
  return Boolean(sessionId && SESSION_ID_PATTERN.test(sessionId));
}

function parseGuestSession(value: string | null): GuestSession | null {
  if (
    !value ||
    Buffer.byteLength(value, "utf8") > MAX_GUEST_SESSION_RECORD_BYTES
  ) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(value);

    if (
      !isRecord(parsed) ||
      !hasExactKeys(parsed, ["cartId", "createdAt"]) ||
      !isUuid(parsed.cartId) ||
      !isIsoTimestamp(parsed.createdAt)
    ) {
      return null;
    }

    return {
      cartId: parsed.cartId,
      createdAt: parsed.createdAt
    };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  expectedKeys: readonly string[],
) {
  const keys = Object.keys(value);

  return (
    keys.length === expectedKeys.length &&
    expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  const timestamp = Date.parse(value);
  return !Number.isNaN(timestamp) && new Date(timestamp).toISOString() === value;
}

export function buildGuestSessionCookieOptions(
  nodeEnv: CookieNodeEnv = config.app.nodeEnv,
) {
  return {
    httpOnly: true,
    maxAge: GUEST_SESSION_TTL_SECONDS,
    path: "/",
    sameSite: "lax",
    secure: nodeEnv === "production"
  } as const;
}

function setGuestSessionCookie(reply: FastifyReply, sessionId: string) {
  reply.setCookie(
    GUEST_SESSION_COOKIE,
    sessionId,
    buildGuestSessionCookieOptions(),
  );
}

export async function createGuestCartContext(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<GuestCartContext> {
  const sessionId = generateSessionId();
  const guestTokenHash = hashSessionId(sessionId);
  const createdAt = new Date();
  const expiresAt = new Date(
    createdAt.getTime() + GUEST_SESSION_TTL_SECONDS * 1000,
  );
  const session: GuestSession = {
    cartId: randomUUID(),
    createdAt: createdAt.toISOString()
  };

  await request.server.pg.query(
    `
      insert into carts (id, guest_token_hash, status, currency, expires_at)
      values ($1, $2, 'active', 'usd', $3)
    `,
    [session.cartId, guestTokenHash, expiresAt.toISOString()],
  );

  try {
    await request.server.redis.setEx(
      buildGuestSessionKey(sessionId),
      GUEST_SESSION_TTL_SECONDS,
      JSON.stringify(session),
    );
  } catch (error) {
    request.log.warn(
      {
        event: "cart.guest_session.cache_failed",
        cacheOperation: "create",
        cartId: session.cartId,
        cacheError: safeErrorDetails(error)
      },
      "Guest cart session cache write failed",
    );
  }

  setGuestSessionCookie(reply, sessionId);

  return {
    cartId: session.cartId,
    sessionId
  };
}

async function hasActiveDurableGuestCart(
  request: FastifyRequest,
  sessionId: string,
  cartId: string,
) {
  const result = await request.server.pg.query<{ id: string }>(
    `
      select id
      from carts
      where id = $1
        and guest_token_hash = $2
        and status = 'active'
        and expires_at > now()
      limit 1
    `,
    [cartId, hashSessionId(sessionId)],
  );

  return result.rows[0]?.id === cartId;
}

type DurableGuestCartRow = {
  created_at: Date | string;
  expires_at: Date | string;
  id: string;
};

function timestamp(value: Date | string) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function findDurableGuestCart(
  request: FastifyRequest,
  sessionId: string,
) {
  const result = await request.server.pg.query<DurableGuestCartRow>(
    `
      select id, created_at, expires_at
      from carts
      where guest_token_hash = $1
        and status = 'active'
        and expires_at > now()
      order by created_at desc, id desc
      limit 1
    `,
    [hashSessionId(sessionId)],
  );

  return result.rows[0] ?? null;
}

async function repairGuestSessionCache(
  request: FastifyRequest,
  sessionId: string,
  cart: DurableGuestCartRow,
) {
  const ttlSeconds = Math.floor(
    (new Date(cart.expires_at).getTime() - Date.now()) / 1000,
  );

  if (ttlSeconds < 1) {
    return false;
  }

  try {
    await request.server.redis.setEx(
      buildGuestSessionKey(sessionId),
      ttlSeconds,
      JSON.stringify({ cartId: cart.id, createdAt: timestamp(cart.created_at) }),
    );
    return true;
  } catch (error) {
    request.log.warn(
      {
        event: "cart.guest_session.cache_failed",
        cacheOperation: "repair",
        cartId: cart.id,
        cacheError: safeErrorDetails(error)
      },
      "Guest cart session cache repair failed",
    );
    return false;
  }
}

async function resolveGuestCartContext(
  request: FastifyRequest,
  sessionId: string,
): Promise<GuestCartContext | null> {
  let cacheOutcome: "error" | "invalid" | "miss" | "stale" = "miss";
  let cachedSession: GuestSession | null = null;

  try {
    const cachedValue = await request.server.redis.get(buildGuestSessionKey(sessionId));
    cachedSession = parseGuestSession(cachedValue);
    cacheOutcome = cachedSession
      ? "stale"
      : cachedValue === null
        ? "miss"
        : "invalid";
  } catch (error) {
    cacheOutcome = "error";
    request.log.warn(
      {
        event: "cart.guest_session.cache_failed",
        cacheOperation: "read",
        cacheError: safeErrorDetails(error)
      },
      "Guest cart session cache read failed",
    );
  }

  if (
    cachedSession &&
    (await hasActiveDurableGuestCart(request, sessionId, cachedSession.cartId))
  ) {
    return { cartId: cachedSession.cartId, sessionId };
  }

  const durableCart = await findDurableGuestCart(request, sessionId);
  if (!durableCart) {
    return null;
  }

  const cacheRepaired = await repairGuestSessionCache(
    request,
    sessionId,
    durableCart,
  );
  request.log.info(
    {
      event: "cart.guest_session.recovered",
      cacheOutcome,
      cacheRepaired,
      cartId: durableCart.id
    },
    "Guest cart session recovered from durable state",
  );

  return { cartId: durableCart.id, sessionId };
}

export async function getOrCreateGuestCartContext(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<GuestCartContext> {
  const sessionId = request.cookies[GUEST_SESSION_COOKIE];

  if (isValidSessionId(sessionId)) {
    const state = await getGuestCartMutationState(request, sessionId);
    if (state?.unresolved_checkout) {
      throw new CartCheckoutStartedError();
    }
    if (state?.active_cart_id) {
      return { cartId: state.active_cart_id, sessionId };
    }
  }

  return createGuestCartContext(request, reply);
}

export async function getGuestCartContext(
  request: FastifyRequest,
): Promise<GuestCartContext | null> {
  const sessionId = request.cookies[GUEST_SESSION_COOKIE];

  if (!isValidSessionId(sessionId)) {
    return null;
  }

  return resolveGuestCartContext(request, sessionId);
}

/** Resolves cookie ownership without Redis, ahead of checkout history used only to preserve the cookie. */
export async function getGuestCartReadContext(
  request: FastifyRequest,
): Promise<GuestCartReadContext | null> {
  const sessionId = request.cookies[GUEST_SESSION_COOKIE];

  if (!isValidSessionId(sessionId)) {
    return null;
  }

  const result = await request.server.pg.query<{
    id: string;
    checkout_started: boolean;
    checkout_pending: boolean;
  }>(
    `
      select
        c.id,
        (c.status = 'active' and c.expires_at > now()) is not true as checkout_started,
        case when c.status = 'checkout_started' and c.expires_at > now()
          then ${GUEST_CART_PENDING_ORDER_SQL}
          else false
        end as checkout_pending
      from carts c
      where c.guest_token_hash = $1
        and (
          (c.status = 'active' and c.expires_at > now())
          or c.status in ${CHECKOUT_CART_STATUSES_SQL}
          or exists (
            select 1 from orders o
            where o.cart_id = c.id
              and (o.status <> 'cancelled' or o.payment_status in ${SETTLED_PAYMENT_STATUSES_SQL})
          )
        )
      order by ((c.status = 'active' and c.expires_at > now()) is true) desc,
        checkout_pending desc, c.created_at desc, c.id desc
      limit 1
    `,
    [hashSessionId(sessionId)],
  );
  const cart = result.rows[0];

  return cart
    ? {
        cartId: cart.id,
        sessionId,
        checkoutStarted: cart.checkout_started,
        checkoutPending: cart.checkout_pending
      }
    : null;
}

export async function getGuestCartSessionContext(
  request: FastifyRequest,
): Promise<GuestCartContext | null> {
  const sessionId = request.cookies[GUEST_SESSION_COOKIE];

  if (!isValidSessionId(sessionId)) {
    return null;
  }

  const result = await request.server.pg.query<{ id: string }>(
    `
      select id
      from carts
      where guest_token_hash = $1
        and (
          (status = 'active' and expires_at > now())
          or status = 'checkout_started'
        )
      order by created_at desc, id desc
      limit 1
    `,
    [hashSessionId(sessionId)],
  );
  const cartId = result.rows[0]?.id;

  if (!cartId) {
    return null;
  }

  return {
    cartId,
    sessionId
  };
}

export async function getGuestCartClaimContext(
  request: FastifyRequest,
) {
  const sessionId = request.cookies[GUEST_SESSION_COOKIE];
  if (!isValidSessionId(sessionId)) {
    return { guestContext: null, preserveCookie: false };
  }

  const state = await getGuestCartMutationState(request, sessionId);
  if (state?.unresolved_checkout) {
    throw new CartClaimConflictError("A cart that has started checkout cannot be claimed.");
  }
  return {
    guestContext: state?.active_cart_id
      ? { cartId: state.active_cart_id, sessionId }
      : null,
    preserveCookie: state?.has_settled_checkout === true
  };
}

async function getGuestCartMutationState(request: FastifyRequest, sessionId: string) {
  // Check every owned cart. A settled order on one cannot make another checkout safe.
  const result = await request.server.pg.query<{
    active_cart_id: string | null;
    has_settled_checkout: boolean;
    unresolved_checkout: boolean;
  }>(
    `
      with owned as (
        select id, status, expires_at, created_at
        from carts
        where guest_token_hash = $1
      ), order_history as (
        select o.cart_id,
          bool_or(o.payment_status in ${SETTLED_PAYMENT_STATUSES_SQL}) as settled,
          bool_or(
            o.payment_status not in ${SETTLED_PAYMENT_STATUSES_SQL}
            and o.status <> 'cancelled'
          ) as unresolved
        from owned c
        join orders o on o.cart_id = c.id
        group by o.cart_id
      )
      select
        (
          select id from owned where status = 'active' and expires_at > now()
          order by created_at desc, id desc
          limit 1
        ) as active_cart_id,
        coalesce(bool_or(h.settled), false) as has_settled_checkout,
        coalesce(bool_or(
          h.unresolved or (c.status in ${CHECKOUT_CART_STATUSES_SQL} and h.settled is not true)
        ), false) as unresolved_checkout
      from owned c
      left join order_history h on h.cart_id = c.id
    `,
    [hashSessionId(sessionId)],
  );
  return result.rows[0] ?? null;
}
