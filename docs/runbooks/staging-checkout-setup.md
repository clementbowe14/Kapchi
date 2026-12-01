# Staging checkout and replay setup

Set up a staging-only checkout for [#115](https://github.com/clementbowe14/Kapchi/issues/115).
This covers a completed sandbox payment, stock consumption, and one durable
confirmation intent. It does not enable email or SMS delivery or sign off the
rest of the staging release gate.

## Vercel and isolated providers

1. Provision an empty, separate PostgreSQL instance or staging project with a
   database named `kapchi_staging`, a TLS Redis instance, a private Blob store,
   a Clerk test instance, and a Stripe sandbox. Do not clone customer data or
   reuse any production credentials. Verify the database provider project and
   database name before applying migrations as a staging database owner.
2. Create two [Vercel projects](https://vercel.com/docs/project-configuration/project-settings)
   from the Kapchi repository. Use `client/` (Next.js, `npm run build`, include
   source files outside the root for the shared policy artifacts) and `backend/`
   ([Fastify detection](https://vercel.com/docs/frameworks/backend/fastify)).
   Use the two projects' HTTPS Preview URLs for the manual checkout replay.
   Keep the storefront access-restricted. Make only the isolated staging API
   reachable by Stripe; do not change production projects' protection or put
   a Vercel bypass token in the webhook URL.
3. Configure values for **Preview, branch `staging` only**, never Production
   or general Preview. Enable [Vercel system variables](https://vercel.com/docs/environment-variables/system-environment-variables)
   so the API can verify the branch and report its commit and deployment ID.
   Deploy the same reviewed Git SHA to both projects. Do not use the Vercel
   Production target or promote the staging deployment.

| Project | Setting | Staging value |
| --- | --- | --- |
| API | `KAPCHI_ENVIRONMENT`, `NODE_ENV` | `staging`, `production` respectively |
| API | `CORS_ALLOWED_ORIGINS`, `CLERK_AUTHORIZED_PARTIES`, `ORDER_LOOKUP_BASE_URL` | Exact storefront HTTPS origin, no trailing slash |
| API | `STRIPE_CHECKOUT_SUCCESS_URL`, `STRIPE_CHECKOUT_CANCEL_URL` | Storefront origin plus `/checkout/confirmation` and `/cart` respectively |
| API | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Sandbox API key and the signing secret for the destination below |
| API | `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_JWT_ISSUER`, `CLERK_JWKS_URL`, `CLERK_JWT_AUDIENCE`, `CLERK_WEBHOOK_SECRET` | Same Clerk test instance; JWT audience must match the issued token's `aud` |
| API | `DATABASE_URL`, `DATABASE_DIRECT_URL` | Pooled and direct connections to `kapchi_staging`, both with `sslmode=verify-full` |
| API | `REDIS_URL`, `CRON_SECRET` | Staging-only TLS connection and independently generated secret |
| Both | `BLOB_READ_WRITE_TOKEN`, `ASSET_UPLOAD_CALLBACK_SECRET_CURRENT`, `ASSET_UPLOAD_CALLBACK_KEY_ID_CURRENT` | Staging private Blob token and matching callback values; API uses token authentication, not Vercel OIDC |
| Storefront | `KAPCHI_ENVIRONMENT`, `NEXT_PUBLIC_API_BASE_URL` | `staging` and `/api/staging-commerce` |
| Storefront | `BACKEND_INTERNAL_URL` | Exact HTTPS origin of the verified staging API Preview, no trailing slash |
| Storefront | `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Same Clerk test instance as API |

For the replay, leave all outbound messaging variables unset. Use an email-type
contact with a synthetic address. Keep secrets in provider settings or a local
credential store, not Git, chat, or evidence. See
[environment ownership](./production-environment.md) for the remaining shared
hardening and connection-budget settings.

Two separate `vercel.app` project hosts are cross-site. The storefront Preview
rewrites only customer cart, checkout, and order reads/lookups to the configured
Fastify API so the browser keeps the existing secure, host-only guest cookie.
Catalog reads already use the API server-side. Admin, artwork upload, and the
Stripe webhook are not routed through this prefix. Do not use this manual
workaround as evidence that the full automated gate's same-site alias
requirement has passed.

## Stripe destination

In the correct sandbox, use [Stripe Workbench Webhooks](https://docs.stripe.com/webhooks#set-up-your-endpoint)
to create a destination for events from your account using snapshot events:

- URL: `https://<staging-api>/payments/webhooks/stripe`
- Events: `checkout.session.completed` and `payment_intent.succeeded`
- Install the destination's signing secret as `STRIPE_WEBHOOK_SECRET` only on
  the staging API and redeploy. Do not use the API key or the CLI listener's
  signing secret in its place.

Check that `/health` reports the intended SHA and immutable deployment ID,
`/ready` passes, and both aliases resolve to their expected deployments.
Use a synthetic, in-stock, fabric-backed listing whose variant points to a
real price created in the same Stripe sandbox. The local `db:seed:local`
command is intentionally not for a hosted database.

## Read-only evidence

After migrations, have the staging database owner run
[staging-checkout-evidence.sql](../../deploy/staging-checkout-evidence.sql).
Provision a dedicated staging database login in the database provider and
grant it only membership in `kapchi_staging_evidence`; do not reuse a runtime,
migration, or admin login. Verify that the login can select both evidence
views and cannot select `public.orders` or `public.stripe_webhook_events`.
It must not inherit broad data-reading or write privileges. Keep its
connection credentials outside Vercel and GitHub.

1. Open one fabric-backed sandbox checkout (quantity one). Before paying,
   query `checkout_evidence.orders` for the order ID and record zero paid,
   stock-consumption, and confirmation events. Record the Vercel deployment
   IDs and release SHA.
2. Pay in the sandbox checkout. Record the Stripe test payment outcome and
   original successful webhook delivery. The order should be paid, the
   payment event and stock-consumption counts should each be one,
   `units_deducted` should equal `fabric_units_ordered`, and
   `confirmation_intents` should be one.
3. [Resend that exact event](https://docs.stripe.com/webhooks#manual-retries)
   to the same staging destination and confirm the retry was accepted.
   Query both evidence views again. The order counters must not change,
   and `checkout_evidence.stripe_deliveries` should show one processed
   inbox row with one processing attempt for that event ID.
4. Record the three snapshots, test-mode status, Stripe event or restricted
   delivery reference, and receipt timestamps in the #115 evidence. Never
   include tokens, contact details, raw payloads, or connection strings.
   A confirmation intent is not proof of email or SMS delivery.
