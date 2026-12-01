import {
  getRewrittenUrl,
  isRewrite,
  unstable_getResponseFromNextConfig
} from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { stagingCommerceRewrites } from "./staging-commerce-rewrites";

const staging = {
  BACKEND_INTERNAL_URL: "https://kapchi-staging-api.example",
  KAPCHI_ENVIRONMENT: "staging",
  NEXT_PUBLIC_API_BASE_URL: "/api/staging-commerce",
  VERCEL: "1",
  VERCEL_ENV: "preview",
  VERCEL_GIT_COMMIT_REF: "staging"
};

function rewrite(path: string) {
  return unstable_getResponseFromNextConfig({
    url: `https://kapchi-staging-storefront.example/api/staging-commerce${path}`,
    nextConfig: { rewrites: async () => stagingCommerceRewrites(staging) }
  });
}

describe("staging commerce rewrites", () => {
  it.each([
    "/cart",
    "/cart/summary",
    "/cart/claim",
    "/cart/items",
    "/cart/items/671e9fb9-3040-45a3-a40c-c43857fef762",
    "/payments/checkout-policy?include=bundle",
    "/payments/checkout-sessions",
    "/payments/checkout-sessions/cs_test_example/status",
    "/orders/lookup",
    "/orders/me"
  ])("forwards %s without redirecting the browser", async (path) => {
    const response = await rewrite(path);
    expect(response.headers.get("location")).toBeNull();
    expect(getRewrittenUrl(response)).toBe(staging.BACKEND_INTERNAL_URL + path);
  });

  it.each([
    "/cart/items/not-an-id",
    "/payments/checkout-sessions/not-a-session/status",
    "/payments/webhooks/stripe",
    "/admin/orders",
    "/assets/upload-intents"
  ])("does not forward %s", async (path) => {
    expect(isRewrite(await rewrite(path))).toBe(false);
  });

  it("does not change deployments using an absolute API URL", () => {
    expect(stagingCommerceRewrites({
      NEXT_PUBLIC_API_BASE_URL: "https://production-api.example",
      VERCEL_ENV: "production"
    })).toEqual([]);
    expect(stagingCommerceRewrites({})).toEqual([]);
  });

  it.each([
    { VERCEL_ENV: "production" },
    { VERCEL_GIT_COMMIT_REF: "main" },
    { VERCEL: undefined },
    { KAPCHI_ENVIRONMENT: undefined }
  ])("rejects the relative configuration outside the staging Preview", (override) => {
    expect(() => stagingCommerceRewrites({ ...staging, ...override })).toThrow(/staging branch/);
  });

  it.each([
    undefined,
    "not-a-url",
    "http://localhost:4000",
    "https://api.example/path",
    "https://api.example?query",
    "https://user@api.example"
  ])("requires an exact HTTPS API origin (%s)", (BACKEND_INTERNAL_URL) => {
    expect(() => stagingCommerceRewrites({ ...staging, BACKEND_INTERNAL_URL })).toThrow(/exact staging API HTTPS origin/);
  });
});
