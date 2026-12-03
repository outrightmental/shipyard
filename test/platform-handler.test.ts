import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The function's entry point and its environment. Everything a machine calls
 * (the fleet, GitHub's webhooks, the tick) must be answered whether or not the
 * identity variables are set: only a console's token is verified against them.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), "utf-8");

/** The names in the function's environment block in infra/lambda.tf. */
function environmentNames(): Set<string> {
  const block = /environment\s*\{\s*variables\s*=\s*\{([\s\S]*?)\n\s{4}\}/.exec(read("infra", "lambda.tf"));
  assert.ok(block, "lambda.tf has an environment block");
  return new Set([...block[1]!.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=/gm)].map((match) => match[1]!));
}

test("the function answers what needs no person's token with the identity variables unset", async () => {
  const machine = { SHIPYARD_TABLE: "table", SHIPYARD_WS_ENDPOINT: "https://ws.invalid/prod", SHIPYARD_SSM_PREFIX: "/shipyard/", SHIPYARD_PUBLIC_URL: "https://shipyard.test", SHIPYARD_PUBLIC_WS: "wss://ws.shipyard.test" };
  const before = { ...process.env };
  Object.assign(process.env, machine, { AWS_REGION: "us-east-1" });
  delete process.env["SHIPYARD_ID_ISSUER"];
  delete process.env["SHIPYARD_ID_AUDIENCE"];
  try {
    const { handler } = await import("../src/platform/handler.js");
    const answer = await handler({ rawPath: "/healthz", requestContext: { http: { method: "GET", path: "/healthz" } } }) as { statusCode: number; body: string };
    assert.equal(answer.statusCode, 200);
    assert.equal((JSON.parse(answer.body) as { service: string }).service, "shipyard");
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
  }
});

test("a console's call with another client's token is refused, though the authorizer passed it", async () => {
  const machine = { SHIPYARD_TABLE: "table", SHIPYARD_WS_ENDPOINT: "https://ws.invalid/prod", SHIPYARD_SSM_PREFIX: "/shipyard/", SHIPYARD_PUBLIC_URL: "https://shipyard.test", SHIPYARD_PUBLIC_WS: "wss://ws.shipyard.test", SHIPYARD_ID_ISSUER: "https://identity.test", SHIPYARD_ID_AUDIENCE: "shipyard" };
  const before = { ...process.env };
  Object.assign(process.env, machine, { AWS_REGION: "us-east-1" });
  try {
    const { handler } = await import("../src/platform/handler.js");
    const claims = { sub: "om_01HZXOPERATOR", aud: "shipyard", client_id: "another-product" };
    const answer = await handler({ rawPath: "/api/state", requestContext: { http: { method: "GET", path: "/api/state" }, authorizer: { jwt: { claims } } } }) as { statusCode: number };
    assert.equal(answer.statusCode, 401);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
  }
});

test("every variable the function will not start without is set in its environment", () => {
  const names = environmentNames();
  const handler = read("src", "platform", "handler.ts");
  const needed = [...handler.matchAll(/required\("([A-Z0-9_]+)"\)/g)].map((match) => match[1]!);
  assert.ok(needed.includes("SHIPYARD_TABLE") && needed.includes("SHIPYARD_ID_ISSUER"));
  for (const name of needed) assert.ok(names.has(name), `${name} is set in infra/lambda.tf`);
});

test("the deploy that moves sign-in keeps the names the code before it will not start without", () => {
  // Deleted, with the two lines in infra/lambda.tf, in the merge after the move (README, the rollout order).
  const names = environmentNames();
  for (const name of ["SHIPYARD_COGNITO_ISSUER", "SHIPYARD_COGNITO_CLIENT_ID"]) assert.ok(names.has(name), `${name} is still set for the code being replaced`);
});
