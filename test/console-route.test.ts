import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

/**
 * The console distribution's viewer-request function (infra/functions/console-route.js), rendered as
 * Terraform renders it (templatefile, its one placeholder) and run as CloudFront runs it: a page on the
 * old name goes to the same page of the console host; everything else is served where it was asked for.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONSOLE = "shipyard.outrightmental.com";
const SERVICE = "shipyard.outright.io";

interface Request {
  uri: string;
  headers: Record<string, { value: string }>;
  querystring: Record<string, { value: string; multiValue?: { value: string }[] }>;
}
interface Response {
  statusCode: number;
  headers: Record<string, { value: string }>;
}

function route(): (event: { request: Request }) => Request | Response {
  const source = readFileSync(join(ROOT, "infra", "functions", "console-route.js"), "utf-8");
  const placeholders = source.match(/[$%]\{[^}]*\}/g) ?? [];
  assert.deepEqual(placeholders, ["${console_host}"], "the file holds templatefile()'s one placeholder and nothing else it would read");
  const sandbox: { handler?: (event: { request: Request }) => Request | Response } = {};
  runInNewContext(`${source.replace("${console_host}", CONSOLE)}\nthis.handler = handler;`, sandbox);
  return sandbox.handler!;
}

const request = (host: string, uri: string, querystring: Request["querystring"] = {}): Request => ({ uri, headers: { host: { value: host } }, querystring });

test("a page on the old name answers 301 to the same page and query on the console host", () => {
  const handler = route();
  const answer = handler({ request: request(SERVICE, "/", { moved: { value: "1" } }) }) as Response;
  assert.equal(answer.statusCode, 301);
  assert.equal(answer.headers["location"]!.value, `https://${CONSOLE}/?moved=1`);

  const deep = handler({
    request: request("Shipyard.Outright.IO", "/fleet-page/x", {
      github: { value: "installed" },
      flag: { value: "" },
      tag: { value: "a", multiValue: [{ value: "a" }, { value: "b%20c" }] },
    }),
  }) as Response;
  assert.equal(deep.statusCode, 301);
  assert.equal(deep.headers["location"]!.value, `https://${CONSOLE}/fleet-page/x?github=installed&flag&tag=a&tag=b%20c`);
});

test("a file on the old name is served as itself, not redirected", () => {
  const handler = route();
  const answer = handler({ request: request(SERVICE, "/assets/app.abc123.js") }) as Request;
  assert.equal(answer.uri, "/assets/app.abc123.js");
});

test("on the console host a page is the single-page app and a file is itself", () => {
  const handler = route();
  assert.equal((handler({ request: request(CONSOLE, "/") }) as Request).uri, "/");
  assert.equal((handler({ request: request(CONSOLE, "/auth/callback", { code: { value: "c" } }) }) as Request).uri, "/index.html");
  assert.equal((handler({ request: request(CONSOLE, "/config.json") }) as Request).uri, "/config.json");
});
