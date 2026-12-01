const prefix = "/api/staging-commerce";

const fixedPaths = [
  "/cart",
  "/cart/summary",
  "/cart/claim",
  "/cart/items",
  "/payments/checkout-policy",
  "/payments/checkout-sessions",
  "/orders/lookup",
  "/orders/me"
];

export function stagingCommerceRewrites(env: Readonly<Partial<NodeJS.ProcessEnv>>) {
  if (env.NEXT_PUBLIC_API_BASE_URL !== prefix) return [];

  if (env.KAPCHI_ENVIRONMENT !== "staging" || env.VERCEL !== "1" ||
      env.VERCEL_ENV !== "preview" || env.VERCEL_GIT_COMMIT_REF !== "staging") {
    throw new Error("The relative staging commerce API is only enabled on the Vercel Preview staging branch.");
  }

  const backend = env.BACKEND_INTERNAL_URL;
  const origin = backend && URL.parse(backend);
  if (!origin || origin.protocol !== "https:" || origin.origin !== backend) {
    throw new Error("BACKEND_INTERNAL_URL must be an exact staging API HTTPS origin.");
  }

  return [
    ...fixedPaths.map((path) => ({ source: prefix + path, destination: backend + path })),
    {
      source: `${prefix}/cart/items/:itemId([A-Fa-f0-9-]{36})`,
      destination: `${backend}/cart/items/:itemId`
    },
    {
      source: `${prefix}/payments/checkout-sessions/:sessionId(cs_[A-Za-z0-9_]{3,252})/status`,
      destination: `${backend}/payments/checkout-sessions/:sessionId/status`
    }
  ];
}
