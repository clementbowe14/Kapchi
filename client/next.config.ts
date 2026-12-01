import type { NextConfig } from "next";
import { stagingCommerceRewrites } from "./lib/staging-commerce-rewrites";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  async rewrites() {
    return stagingCommerceRewrites(process.env);
  }
};

export default nextConfig;
