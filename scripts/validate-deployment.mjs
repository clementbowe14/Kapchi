#!/usr/bin/env node

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const expectedCrons = new Map([
  ["/internal/cron/messages", "* * * * *"],
  ["/internal/cron/refunds", "* * * * *"],
  ["/internal/cron/inventory", "*/5 * * * *"],
  ["/internal/cron/maintenance", "*/15 * * * *"],
  ["/internal/cron/health", "*/15 * * * *"]
]);

const forbiddenSecretValuePatterns = [
  /sk_(?:live|test)_[A-Za-z0-9]+/,
  /whsec_[A-Za-z0-9]+/,
  /postgres(?:ql)?:\/\/[^\s]+:[^\s]+@/,
  /redis(?:s)?:\/\/[^\s]+:[^\s]+@/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/
];

function assertNoSecretLikeValues(text, label) {
  for (const pattern of forbiddenSecretValuePatterns) {
    assert.ok(!pattern.test(text), `${label} contains a secret-like value: ${pattern}`);
  }
}

export async function findFastifyEntrypoints(backendRoot) {
  const candidates = /^(?:app|index|server)\.(?:js|mjs|cjs|ts|cts|mts)$/;
  const files = await readdir(backendRoot);
  const source = await readdir(path.join(backendRoot, "src"));
  return [
    ...files.filter((file) => candidates.test(file)),
    ...source.filter((file) => candidates.test(file)).map((file) => `src/${file}`)
  ];
}

export function validateFastifyEntrypoint(text, candidates) {
  assert.deepEqual(candidates, ["src/server.ts"], "Vercel must detect only src/server.ts as the Fastify entrypoint");
  for (const fragment of [
    'import Fastify, { LogController } from "fastify"',
    "const server = Fastify({",
    "registerServerPlugins(server)",
    "export default async function handler(",
    "await server.ready()",
    'if (process.env.VERCEL !== "1")',
    "server.listen({"
  ]) {
    assert.ok(text.includes(fragment), `Fastify entrypoint is missing: ${fragment}`);
  }
  assert.ok(!text.includes("createServer("), "Fastify entrypoint must use zero-configuration framework detection");
  return { entrypoint: "src/server.ts", platform: "vercel-zero-config" };
}

export function validateProCronTemplate(text) {
  assertNoSecretLikeValues(text, "Vercel cron template");
  const configuration = JSON.parse(text);
  assert.equal(configuration.$schema, "https://openapi.vercel.sh/vercel.json");
  assert.equal(configuration.crons?.length, expectedCrons.size, "unexpected planned cron route count");
  for (const cron of configuration.crons) {
    assert.equal(expectedCrons.get(cron.path), cron.schedule, `unexpected cron definition for ${cron.path}`);
  }
  return { plannedCronCount: configuration.crons.length, requiredPlan: "pro-or-external-scheduler" };
}

export function validateMigrationWorkflow(text) {
  for (const fragment of [
    "workflow_dispatch:",
    "environment: production",
    "group: production-database-migration",
    "cancel-in-progress: false",
    "VERCEL_BACKEND_PROJECT_ID",
    "vercel@65.9.0 pull",
    "vercel@65.9.0 env run -e production -- npm run db:migrate:apply",
    "vercel@65.9.0 env run -e production -- npm run db:migrate:check"
  ]) {
    assert.ok(text.includes(fragment), `migration workflow is missing: ${fragment}`);
  }
  assert.ok(!text.includes("DATABASE_URL:"), "migration workflow must not copy database secrets into GitHub");
  return { migrationEnvironment: "vercel-production", serialized: true };
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const configuration = validateFastifyEntrypoint(
    await readFile(path.join(root, "backend/src/server.ts"), "utf8"),
    await findFastifyEntrypoints(path.join(root, "backend"))
  );
  const cronTemplate = validateProCronTemplate(await readFile(path.join(root, "deploy/vercel.crons.pro.template.json"), "utf8"));
  const workflow = validateMigrationWorkflow(await readFile(path.join(root, ".github/workflows/production-migrate.yml"), "utf8"));
  console.log(JSON.stringify({ event: "deployment.configuration.validated", ...configuration, ...cronTemplate, ...workflow }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(JSON.stringify({ event: "deployment.configuration.invalid", errorCode: "DEPLOYMENT_CONFIGURATION_INVALID", reason: error.message }));
    process.exitCode = 1;
  });
}
