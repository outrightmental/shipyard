import test from "node:test";
import assert from "node:assert/strict";
import {
  SIGNAL_MAX_ANSWER_BYTES,
  SIGNAL_MAX_WINDOWS,
  SIGNAL_RETELL_AFTER_MS,
  SIGNAL_TELL_SERVICE,
  SIGNAL_TELL_TIMEOUT_MS,
  freshQuotaReading,
} from "../src/platform/signal.js";
import { signedHeaders, type AwsCredentials } from "../src/platform/sigv4.js";
import { call, enrollMachine, event, testPlatform, type TestPlatform } from "./platform-helpers.js";

// Telling Signal (src/platform/signal.ts): a fleet member's live reading of
// its Claude account's quota, passed on from the events route. Signal is a
// `fetch` the test answers; nothing here reaches a network.

const TELL_URL = "https://signal.test/role/tell/shipyard";
/** A role's credentials in shape, and nobody's: the key id is AWS's own example. */
const ROLE: AwsCredentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: `not-a-key-${"0f".repeat(15)}`,
  sessionToken: `not-a-session-${"1e".repeat(20)}`,
  region: "us-east-1",
};
/** What of the role must never reach a log. */
const ROLE_SECRETS = [ROLE.accessKeyId, ROLE.secretAccessKey, ROLE.sessionToken!];
const START = Date.parse("2026-11-15T12:00:00Z");
const FIVE_HOUR_RESET = Date.parse("2026-11-15T15:00:00Z");
const WEEKLY_RESET = Date.parse("2026-11-19T09:00:00Z");
const MINUTE = 60_000;

interface Told {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** What Signal answers a call whose one reading it kept (its costs/quota.mjs). */
const KEPT = { ok: true, readings: 1, checks: 0, repeated: 0, superseded: 0, unmatched: [], refused: [], dropped: [] };

/** A platform that has somewhere to tell Signal and a role to tell it as. */
function tellingPlatform(options: { url?: string | null; role?: AwsCredentials | null } = {}): TestPlatform {
  const t = testPlatform();
  t.p.settings.signalTellUrl = options.url === undefined ? TELL_URL : options.url;
  const role = options.role === undefined ? ROLE : options.role;
  t.p.credentials = () => role;
  t.onFetch((url) => (url === TELL_URL ? KEPT : undefined));
  return t;
}

/** What Signal was sent, in order. */
function told(t: TestPlatform): Told[] {
  return t.fetched
    .filter((request) => request.url.includes("/tell/"))
    .map((request) => ({ ...request, body: JSON.parse(request.body) as Record<string, unknown> }));
}

/** A live reading, as a member that reads every window emits one. */
function reading(t: TestPlatform, windows: Record<string, { usedPercent: number; resetsAtMs: number | null }>, extra: Record<string, unknown> = {}) {
  const [window, shown] = Object.entries(windows)[0] ?? [null, { usedPercent: null, resetsAtMs: null }];
  return event("usage-update", {
    status: "ok",
    window,
    usedPercent: shown.usedPercent,
    resetsAtMs: shown.resetsAtMs,
    fetchedAtMs: t.nowMs() - 1_000,
    windows,
    reason: "",
    ...extra,
  });
}

async function post(t: TestPlatform, token: string, events: unknown[]) {
  return call(t, "POST", "/fleet/events", { boot: "b1", events }, { token });
}

const BOTH = {
  five_hour: { usedPercent: 41.2, resetsAtMs: FIVE_HOUR_RESET },
  seven_day: { usedPercent: 12, resetsAtMs: WEEKLY_RESET },
};

test("a member's live reading is told to Signal: every window and the member, and no login a member does not know", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");

  const res = await post(t, atlas.token, [event("log-message", { message: "thinking" }), reading(t, BOTH)]);
  assert.equal(res.status, 200);
  assert.equal(res.body["ok"], true);

  const requests = told(t);
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.url, TELL_URL);
  assert.equal(request.method, "POST");
  assert.equal(request.headers["content-type"], "application/json");

  // Signed as the role, for API Gateway, at the platform's own clock: no token of any kind.
  assert.match(
    request.headers["authorization"]!,
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261115\/us-east-1\/execute-api\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
  );
  assert.equal(request.headers["x-amz-date"], "20261115T120000Z");
  assert.equal(request.headers["x-amz-security-token"], ROLE.sessionToken);
  assert.ok(!request.headers["authorization"]!.includes("Bearer"));
  assert.ok(!JSON.stringify(request).includes(ROLE.secretAccessKey), "the secret key signs and is never sent");
  assert.deepEqual(Object.keys(request.headers).sort(), ["authorization", "content-type", "x-amz-date", "x-amz-security-token"]);
  // The signature is over the very body that was sent.
  const sent = t.fetched.find((each) => each.url === TELL_URL)!;
  assert.equal(request.headers["authorization"], signedHeaders({
    method: "POST", url: TELL_URL, body: sent.body, service: SIGNAL_TELL_SERVICE,
    headers: { "content-type": "application/json" }, credentials: ROLE, nowMs: START,
  })["authorization"]);
  assert.deepEqual(request.body, {
    at: "2026-11-15T12:00:00.000Z",
    quotas: [{
      provider: "anthropic",
      member: atlas.memberId,
      name: "max-1",
      readAt: "2026-11-15T11:59:59.000Z",
      windows: {
        five_hour: { usedPct: 41.2, resetsAt: "2026-11-15T15:00:00.000Z" },
        seven_day: { usedPct: 12, resetsAt: "2026-11-19T09:00:00.000Z" },
      },
    }],
  });
  assert.match(atlas.memberId, /^m_[0-9a-f]{6,16}$/, "the member id is one Signal takes");

  // What was told is kept, so the next reading can be measured against it.
  const row = await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota");
  assert.deepEqual(row?.["windows"], {
    five_hour: { pct: 41, resetsAtMs: FIVE_HOUR_RESET },
    seven_day: { pct: 12, resetsAtMs: WEEKLY_RESET },
  });
  assert.equal(row?.["at"], "2026-11-15T12:00:00.000Z");
  assert.deepEqual(t.logs.filter((line) => line.includes("signal")), [], "a telling that went well says nothing");
});

const LOGIN_A = "a".repeat(64);
const LOGIN_B = "b".repeat(64);

test("the login a member learned is told with its reading, and kept as told", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");

  await post(t, atlas.token, [reading(t, BOTH, { login: LOGIN_A })]);
  const quota = (told(t)[0]!.body["quotas"] as Array<Record<string, unknown>>)[0]!;
  assert.equal(quota["login"], LOGIN_A);
  assert.equal((await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"))?.["login"], LOGIN_A);
});

test("a change of login is told at once, though no number moved", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");

  await post(t, atlas.token, [reading(t, BOTH, { login: LOGIN_A })]);
  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, BOTH, { login: LOGIN_A })]);
  assert.equal(told(t).length, 1, "the same account and the same numbers wait for the quarter hour");
  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, BOTH, { login: LOGIN_B })]);
  assert.equal(told(t).length, 2);
  assert.equal((told(t)[1]!.body["quotas"] as Array<Record<string, unknown>>)[0]!["login"], LOGIN_B);
  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.equal(told(t).length, 3, "a login no longer known is news too");
  assert.ok(!("login" in (told(t)[2]!.body["quotas"] as Array<Record<string, unknown>>)[0]!));
});

test("a login that is not a digest is not sent", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");

  for (const login of ["someone@example.com", "A".repeat(64), "a".repeat(63), 42]) {
    t.advance(SIGNAL_RETELL_AFTER_MS);
    await post(t, atlas.token, [reading(t, BOTH, { login })]);
  }
  for (const request of told(t)) {
    assert.ok(!("login" in (request.body["quotas"] as Array<Record<string, unknown>>)[0]!));
    assert.ok(!JSON.stringify(request.body).includes("@"));
  }
});

test("an unchanged reading is not told again inside a quarter of an hour, and is told once it has passed", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");

  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.equal(told(t).length, 1);

  // A minute on: the same whole percent, a reset that differs by a fraction of a second.
  for (let minute = 1; minute <= 14; minute++) {
    t.advance(MINUTE);
    await post(t, atlas.token, [reading(t, {
      five_hour: { usedPercent: 41.4, resetsAtMs: FIVE_HOUR_RESET + 300 },
      seven_day: { usedPercent: 12.3, resetsAtMs: WEEKLY_RESET - 250 },
    })]);
  }
  assert.equal(told(t).length, 1, "fourteen minutes of the same reading are one telling");

  t.advance(MINUTE);
  assert.equal(t.nowMs() - START, SIGNAL_RETELL_AFTER_MS);
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.equal(told(t).length, 2, "at fifteen minutes Signal hears the member still reads");
  assert.equal(told(t)[1]!.body["at"], "2026-11-15T12:15:00.000Z");

  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.equal(told(t).length, 2, "and the quarter of an hour starts again from that telling");
});

test("a reading is told at once when a window's whole percent or reset moves, or a window comes or goes", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const windowsTold = () => told(t).map((request) => (request.body["quotas"] as Array<{ windows: unknown }>)[0]!.windows);

  await post(t, atlas.token, [reading(t, BOTH)]);
  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, { ...BOTH, five_hour: { usedPercent: 42, resetsAtMs: FIVE_HOUR_RESET } })]);
  assert.equal(told(t).length, 2, "a whole percent more of the 5-hour window");

  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, { five_hour: { usedPercent: 42, resetsAtMs: FIVE_HOUR_RESET }, seven_day: { usedPercent: 13, resetsAtMs: WEEKLY_RESET } })]);
  assert.equal(told(t).length, 3, "a whole percent more of the week, the window the gauge does not show");

  t.advance(MINUTE);
  const next = { five_hour: { usedPercent: 0, resetsAtMs: null }, seven_day: { usedPercent: 13, resetsAtMs: WEEKLY_RESET } };
  await post(t, atlas.token, [reading(t, next)]);
  assert.equal(told(t).length, 4, "the 5-hour window reset");

  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, { ...next, five_hour: { usedPercent: 0, resetsAtMs: FIVE_HOUR_RESET + 5 * 60 * MINUTE } })]);
  assert.equal(told(t).length, 5, "a new window opened: the same percent, another reset");

  t.advance(MINUTE);
  const withModel = { ...next, five_hour: { usedPercent: 0, resetsAtMs: FIVE_HOUR_RESET + 5 * 60 * MINUTE }, seven_day_opus: { usedPercent: 60, resetsAtMs: WEEKLY_RESET } };
  await post(t, atlas.token, [reading(t, withModel)]);
  assert.equal(told(t).length, 6, "a window under a name of its own appeared");
  assert.deepEqual(Object.keys(windowsTold()[5] as object), ["five_hour", "seven_day", "seven_day_opus"]);

  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, { seven_day: withModel.seven_day, seven_day_opus: withModel.seven_day_opus })]);
  assert.equal(told(t).length, 7, "the account stopped reporting a 5-hour window");
  assert.deepEqual(windowsTold()[6], {
    seven_day: { usedPct: 13, resetsAt: "2026-11-19T09:00:00.000Z" },
    seven_day_opus: { usedPct: 60, resetsAt: "2026-11-19T09:00:00.000Z" },
  });

  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, { seven_day: withModel.seven_day, seven_day_opus: withModel.seven_day_opus })]);
  assert.equal(told(t).length, 7, "and the same again is not told");
});

test("each member is measured against what was told of it, not of another", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const hermes = await enrollMachine(t, "max-2");
  await post(t, atlas.token, [reading(t, BOTH)]);
  await post(t, hermes.token, [reading(t, BOTH)]);
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.deepEqual(
    told(t).map((request) => (request.body["quotas"] as Array<{ member: string; name: string }>)[0]!).map((quota) => [quota.member, quota.name]),
    [[atlas.memberId, "max-1"], [hermes.memberId, "max-2"]],
  );
});

test("a held reading, a failed one and one with nothing to read with are never told", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const numbers = { window: "five_hour", usedPercent: 41, resetsAtMs: FIVE_HOUR_RESET, fetchedAtMs: START, windows: BOTH };

  const res = await post(t, atlas.token, [
    // The last good numbers, under a read that failed: old numbers.
    event("usage-update", { ...numbers, status: "unavailable", reason: "Anthropic is overloaded (HTTP 529)", heldFromMs: START - MINUTE }),
    event("usage-update", { status: "unavailable", window: null, usedPercent: null, resetsAtMs: null, fetchedAtMs: START, reason: "could not reach the Anthropic usage endpoint" }),
    event("usage-update", { status: "unconfigured", window: null, usedPercent: null, resetsAtMs: null, fetchedAtMs: START, reason: "no Claude login to read it with" }),
    // "ok" and held at once is not a thing a member says; if one did, it is still old numbers.
    event("usage-update", { ...numbers, status: "ok", reason: "", heldFromMs: START - MINUTE }),
    // No status, no time it was read, no window that can be read.
    event("usage-update", { ...numbers, status: undefined }),
    event("usage-update", { ...numbers, status: "ok", fetchedAtMs: "noon" }),
    event("usage-update", { status: "ok", fetchedAtMs: START, window: null, usedPercent: null, resetsAtMs: null }),
    event("usage-update", { status: "ok", fetchedAtMs: START, windows: { five_hour: { usedPercent: "41" }, seven_day: null } }),
  ]);
  assert.equal(res.status, 200);
  assert.deepEqual(told(t), []);
  assert.equal(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null);

  assert.equal(freshQuotaReading([]), null);
  assert.equal(freshQuotaReading([event("log-message", { message: "usage-update" })]), null);
});

test("of the readings in one post, the last live one is told", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  await post(t, atlas.token, [
    reading(t, { seven_day: { usedPercent: 10, resetsAtMs: WEEKLY_RESET } }, { fetchedAtMs: START - 2 * MINUTE }),
    reading(t, { seven_day: { usedPercent: 11, resetsAtMs: WEEKLY_RESET } }, { fetchedAtMs: START - MINUTE }),
    event("usage-update", { status: "unavailable", window: "seven_day", usedPercent: 11, resetsAtMs: WEEKLY_RESET, fetchedAtMs: START, reason: "Anthropic is overloaded (HTTP 529)", heldFromMs: START - MINUTE }),
    event("log-message", { message: "thinking" }),
  ]);
  const requests = told(t);
  assert.equal(requests.length, 1, "one post tells Signal once");
  const quota = (requests[0]!.body["quotas"] as Array<Record<string, unknown>>)[0]!;
  assert.equal(quota["readAt"], "2026-11-15T11:59:00.000Z");
  assert.deepEqual(quota["windows"], { seven_day: { usedPct: 11, resetsAt: "2026-11-19T09:00:00.000Z" } });
});

test("a member that reads only the window its gauge shows has that window told", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  await post(t, atlas.token, [event("usage-update", {
    status: "ok", window: "seven_day", usedPercent: 7, resetsAtMs: null, fetchedAtMs: START, reason: "",
  })]);
  const quota = (told(t)[0]!.body["quotas"] as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(quota["windows"], { seven_day: { usedPct: 7, resetsAt: null } });
});

test("a member's name that holds an address is not sent, and no account is named in its place", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "atlas");
  await call(t, "PATCH", `/api/fleet/${atlas.memberId}`, { name: "held-@-in-it" });
  await post(t, atlas.token, [reading(t, BOTH)]);

  const request = told(t)[0]!;
  const quota = (request.body["quotas"] as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(Object.keys(quota).sort(), ["member", "provider", "readAt", "windows"]);
  assert.ok(!JSON.stringify(request).includes("@"), "nothing sent holds an address");

  await call(t, "PATCH", `/api/fleet/${atlas.memberId}`, { name: "max-1" });
  t.advance(SIGNAL_RETELL_AFTER_MS);
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.equal((told(t)[1]!.body["quotas"] as Array<Record<string, unknown>>)[0]!["name"], "max-1");
});

test("no more windows are sent than Signal takes, and none under a name it would refuse", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const windows: Record<string, { usedPercent: number; resetsAtMs: number | null }> = {};
  for (let n = 0; n < 12; n++) windows[`model_${n}`] = { usedPercent: n, resetsAtMs: null };
  windows["Not A Plain Name"] = { usedPercent: 5, resetsAtMs: null };
  windows["held-@-in-it"] = { usedPercent: 5, resetsAtMs: null };
  windows["seven_day"] = { usedPercent: 300, resetsAtMs: WEEKLY_RESET };
  windows["five_hour"] = { usedPercent: -4, resetsAtMs: Number.MAX_VALUE };
  await post(t, atlas.token, [reading(t, windows)]);

  const sent = (told(t)[0]!.body["quotas"] as Array<{ windows: Record<string, unknown> }>)[0]!.windows;
  assert.equal(Object.keys(sent).length, SIGNAL_MAX_WINDOWS);
  assert.deepEqual(sent["seven_day"], { usedPct: 100, resetsAt: "2026-11-19T09:00:00.000Z" }, "the gauge's window is kept first, clamped");
  assert.ok(!("five_hour" in sent), "a window whose reset is no instant is not sent");
  assert.ok(Object.keys(sent).every((id) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)));
});

test("with no role to tell as, or nowhere to tell, nothing is asked for, read, sent, kept or said", async () => {
  const nowhere = [
    { role: null },
    { url: null },
    { url: "" },
    { url: "http://signal.test/role/tell/shipyard" },
    { url: `${TELL_URL}?as=another` },
    { url: "not an address" },
  ];
  for (const options of nowhere) {
    const t = tellingPlatform(options);
    const atlas = await enrollMachine(t, "max-1");
    let asked = 0;
    const get = t.p.secrets.get.bind(t.p.secrets);
    t.p.secrets.get = async (name) => { asked++; return get(name); };
    let read = 0;
    const tableGet = t.table.get.bind(t.table);
    t.table.get = async (pk, sk) => { if (pk.startsWith("TOLD#")) read++; return tableGet(pk, sk); };

    const res = await post(t, atlas.token, [reading(t, BOTH)]);
    assert.equal(res.status, 200, JSON.stringify(options));
    t.advance(MINUTE);
    assert.equal((await post(t, atlas.token, [reading(t, BOTH)])).status, 200);
    assert.equal(asked, 0, `a secret was asked for: ${JSON.stringify(options)}`);
    assert.equal(read, 0, `what was told was read: ${JSON.stringify(options)}`);
    assert.deepEqual(told(t), [], JSON.stringify(options));
    assert.deepEqual(t.fetched, [], "no request of any kind was made");
    assert.equal(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null);
    assert.deepEqual(t.logs.filter((line) => line.includes("signal")), []);
  }
});

test("the role is asked for with each telling, so credentials that turn up or change are the ones signed with", async () => {
  const t = tellingPlatform({ role: null });
  const atlas = await enrollMachine(t, "max-1");
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.deepEqual(t.fetched, []);

  // No back-off to wait out: the next reading is told as the role the platform now has.
  t.p.credentials = () => ROLE;
  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.equal(told(t).length, 1);
  assert.match(told(t)[0]!.headers["authorization"]!, /Credential=AKIDEXAMPLE\/20261115\/us-east-1\/execute-api\/aws4_request/);

  // Long-lived credentials carry no session token, and none is sent or signed.
  const { sessionToken: _sessionToken, ...longLived } = ROLE;
  t.p.credentials = () => ({ ...longLived, accessKeyId: "AKIDANOTHER", region: "eu-west-1" });
  t.advance(MINUTE);
  await post(t, atlas.token, [reading(t, { ...BOTH, five_hour: { usedPercent: 60, resetsAtMs: FIVE_HOUR_RESET } })]);
  const second = told(t)[1]!;
  assert.match(second.headers["authorization"]!, /Credential=AKIDANOTHER\/20261115\/eu-west-1\/execute-api\/aws4_request, SignedHeaders=content-type;host;x-amz-date, /);
  assert.equal(second.headers["x-amz-date"], "20261115T120200Z");
  assert.equal("x-amz-security-token" in second.headers, false);
});

test("a request to an API Gateway address is signed for the API's region, not the function's", async () => {
  const url = "https://a1b2c3d4e5.execute-api.us-west-2.amazonaws.com/role/tell/shipyard";
  const t = tellingPlatform({ url });
  t.onFetch((each) => (each === url ? KEPT : undefined));
  const atlas = await enrollMachine(t, "max-1");
  await post(t, atlas.token, [reading(t, BOTH)]);
  const sent = told(t);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, url);
  assert.match(sent[0]!.headers["authorization"]!, /Credential=AKIDEXAMPLE\/20261115\/us-west-2\/execute-api\/aws4_request/);
});

test("the signature is AWS's own: the worked example of its Signature Version 4 test suite, reproduced", () => {
  // The `post-vanilla` request: AWS's example credentials, and the signature AWS publishes for them.
  const headers = signedHeaders({
    method: "POST",
    url: "https://example.amazonaws.com/",
    body: "",
    service: "service",
    credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1" },
    nowMs: Date.parse("2015-08-30T12:36:00Z"),
  });
  assert.equal(headers["x-amz-date"], "20150830T123600Z");
  assert.equal(
    headers["authorization"],
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b",
  );
  assert.equal("host" in headers, false, "fetch writes Host itself");
});

test("everything handed to the signer is signed, and what it cannot sign rightly it refuses", () => {
  const request = {
    method: "POST", url: TELL_URL, body: "{}", service: SIGNAL_TELL_SERVICE,
    headers: { "Content-Type": "application/json" }, credentials: ROLE, nowMs: START,
  };
  const headers = signedHeaders(request);
  assert.equal(headers["content-type"], "application/json", "a header's name is sent as it was signed");
  const signature = headers["authorization"];
  for (const other of [
    { ...request, body: "{ }" },
    { ...request, url: "https://signal.test/role/tell/another" },
    { ...request, url: "https://other.test/role/tell/shipyard" },
    { ...request, method: "PUT" },
    { ...request, service: "lambda" },
    { ...request, headers: { "content-type": "text/plain" } },
    { ...request, nowMs: START + 1_000 },
    { ...request, credentials: { ...ROLE, region: "us-west-2" } },
    { ...request, credentials: { ...ROLE, secretAccessKey: "another" } },
    { ...request, credentials: { ...ROLE, sessionToken: "another" } },
  ]) {
    assert.notEqual(signedHeaders(other)["authorization"], signature, JSON.stringify({ ...other, credentials: undefined }));
  }
  assert.throws(() => signedHeaders({ ...request, url: `${TELL_URL}?x=1` }), /no query string/);
  for (const missing of ["accessKeyId", "secretAccessKey", "region"] as const) {
    assert.throws(() => signedHeaders({ ...request, credentials: { ...ROLE, [missing]: "" } }), /no credentials/);
  }
});

test("a reading Signal answers 200 to and did not take is not kept as told, and the log says so", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const answers: unknown[] = [
    // The member's clock runs fast: Signal refuses the reading and answers 200.
    { ...KEPT, readings: 0, refused: [{ index: 0, why: "`readAt` is ahead of now: secret-in-an-answer" }] },
    // Nothing named as refused, and nothing counted either.
    { ok: true, readings: 0, checks: 0, repeated: 0, superseded: 0, unmatched: [] },
    { ok: true },
    { ...KEPT, refused: "secret-in-an-answer" },
    // No answer Signal makes.
    new Response("<html>secret-in-an-answer</html>", { status: 200 }),
    new Response(JSON.stringify(["secret-in-an-answer"]), { status: 200 }),
    new Response(null, { status: 204 }),
    new Response(JSON.stringify({ ...KEPT, dropped: "x".repeat(SIGNAL_MAX_ANSWER_BYTES) }), { status: 200 }),
  ];
  let n = 0;
  t.onFetch(() => answers[n++]);

  for (let attempt = 0; attempt < answers.length; attempt++) {
    const res = await post(t, atlas.token, [reading(t, BOTH)]);
    assert.equal(res.status, 200);
    assert.equal(res.body["ok"], true);
    assert.equal(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null, `answer ${attempt} was kept as told`);
    t.advance(MINUTE);
  }
  assert.equal(told(t).length, answers.length, "a reading Signal did not take is offered again with the next");
  assert.deepEqual(t.logs.filter((line) => line.startsWith("signal tell")), [
    `signal tell ${atlas.memberId}: refused`,
    `signal tell ${atlas.memberId}: refused`,
    `signal tell ${atlas.memberId}: refused`,
    `signal tell ${atlas.memberId}: refused`,
    `signal tell ${atlas.memberId}: answer unread`,
    `signal tell ${atlas.memberId}: answer unread`,
    `signal tell ${atlas.memberId}: answer unread`,
    `signal tell ${atlas.memberId}: answer unread`,
  ]);
  const logged = t.logs.join("\n");
  for (const secret of [...ROLE_SECRETS, "AWS4", "Credential", "signal.test", "/tell/", "secret-in-an-answer", "readAt", "ahead", "max-1"]) {
    assert.ok(!logged.includes(secret), `the log holds ${secret}`);
  }

  // A reading Signal already has, or has a newer one than, is one it took.
  for (const answer of [{ ...KEPT, readings: 0, repeated: 1 }, { ...KEPT, readings: 0, superseded: 1 }]) {
    await t.table.delete(`TOLD#${atlas.memberId}`, "signal-quota");
    t.onFetch(() => answer);
    await post(t, atlas.token, [reading(t, BOTH)]);
    assert.notEqual(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null);
    t.advance(MINUTE);
  }
});

test("an answer that comes slowly is given the same bound as the request", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const inner = t.p.fetch;
  // The headers at once, and a body that never ends.
  t.p.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === TELL_URL
      ? new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("{")); } }), { status: 200 })
      : inner(input, init)) as typeof fetch;
  const started = Date.now();
  const res = await post(t, atlas.token, [reading(t, BOTH)]);
  const took = Date.now() - started;
  assert.equal(res.status, 200);
  assert.ok(took >= SIGNAL_TELL_TIMEOUT_MS - 100, `gave up after ${took} ms, before the bound`);
  assert.ok(took < SIGNAL_TELL_TIMEOUT_MS + 1_000, `held the post ${took} ms`);
  assert.deepEqual(t.logs.filter((line) => line.startsWith("signal tell")), [`signal tell ${atlas.memberId}: TimeoutError`]);
  assert.equal(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null);
});

test("a post with no reading in it asks for no credentials and reads nothing", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  let asked = 0;
  t.p.credentials = () => { asked++; return ROLE; };
  const res = await post(t, atlas.token, [event("log-message", { message: "thinking" }), event("iteration-start", { engineIndex: 0 })]);
  assert.equal(res.status, 200);
  assert.equal(asked, 0);
  assert.deepEqual(told(t), []);
});

test("a Signal that refuses, fails or cannot be reached never fails the member's post, and is offered the reading again", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const answers: Array<() => Response> = [
    // API Gateway's answer to a role that may not call the route, naming the role and the route.
    () => new Response(JSON.stringify({ Message: `User: arn:aws:sts::000000000000:assumed-role/secret-in-an-answer is not authorized to perform: execute-api:Invoke on ${TELL_URL}` }), { status: 403 }),
    () => new Response("upstream fell over: secret-in-an-answer", { status: 502 }),
    () => { throw new TypeError(`fetch failed: connect ECONNREFUSED ${TELL_URL} with ${ROLE.sessionToken}`); },
    () => { throw Object.assign(new Error("odd"), { name: `AWS4 ${ROLE.secretAccessKey}` }); },
    () => { throw `a string that holds ${ROLE.secretAccessKey}`; },
  ];
  let n = 0;
  t.onFetch(() => answers[n++]!());

  for (let attempt = 0; attempt < answers.length; attempt++) {
    const res = await post(t, atlas.token, [reading(t, BOTH)]);
    assert.equal(res.status, 200);
    assert.equal(res.body["ok"], true);
    t.advance(MINUTE);
  }
  assert.equal(told(t).length, answers.length, "a reading Signal did not take is offered again a minute later");
  assert.equal(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null, "nothing is kept as told that was not taken");

  const lines = t.logs.filter((line) => line.startsWith("signal tell"));
  assert.deepEqual(lines, [
    `signal tell ${atlas.memberId}: HTTP 403`,
    `signal tell ${atlas.memberId}: HTTP 502`,
    `signal tell ${atlas.memberId}: TypeError`,
    `signal tell ${atlas.memberId}: Error`,
    `signal tell ${atlas.memberId}: Error`,
  ]);
  const logged = t.logs.join("\n");
  for (const secret of [...ROLE_SECRETS, "AWS4", "Credential", "assumed-role", "signal.test", "/tell/", "secret-in-an-answer", "ECONNREFUSED", "usedPct", "max-1"]) {
    assert.ok(!logged.includes(secret), `the log holds ${secret}`);
  }

  // Signal is back: the reading is taken, and kept as told.
  t.onFetch(() => KEPT);
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.notEqual(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null);
});

test("a table, or credentials, that fail under the telling do not fail the post either", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const tableGet = t.table.get.bind(t.table);
  t.table.get = async (pk, sk) => {
    if (pk.startsWith("TOLD#")) throw Object.assign(new Error(`AccessDenied on ${pk}`), { name: "AccessDeniedException" });
    return tableGet(pk, sk);
  };
  const res = await post(t, atlas.token, [reading(t, BOTH)]);
  assert.equal(res.status, 200);
  t.table.get = tableGet;

  // Credentials that cannot be read, and ones that cannot be signed with.
  t.advance(MINUTE);
  t.p.credentials = () => { throw new RangeError(`no role: ${ROLE.secretAccessKey}`); };
  assert.equal((await post(t, atlas.token, [reading(t, BOTH)])).status, 200);
  t.advance(MINUTE);
  t.p.credentials = () => ({ ...ROLE, region: "" });
  assert.equal((await post(t, atlas.token, [reading(t, BOTH)])).status, 200);

  assert.deepEqual(told(t), []);
  assert.deepEqual(t.logs.filter((line) => line.startsWith("signal tell")), [
    `signal tell ${atlas.memberId}: AccessDeniedException`,
    `signal tell ${atlas.memberId}: RangeError`,
    `signal tell ${atlas.memberId}: Error`,
  ]);
  assert.ok(!t.logs.join("\n").includes(ROLE.secretAccessKey));
});

test("a Signal that never answers holds a member's post for the bound and no longer", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  const inner = t.p.fetch;
  let heeded = 0;

  // First a Signal that hangs and lets go when it is told to; then one that
  // does not heed the signal at all.
  const hangs: Array<(init?: RequestInit) => Promise<Response>> = [
    (init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => { heeded++; reject(init.signal!.reason); });
    }),
    () => new Promise<Response>(() => undefined),
  ];
  for (const hang of hangs) {
    t.p.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === TELL_URL ? hang(init) : inner(input, init)) as typeof fetch;
    const started = Date.now();
    const res = await post(t, atlas.token, [reading(t, BOTH)]);
    const took = Date.now() - started;
    assert.equal(res.status, 200);
    assert.equal(res.body["ok"], true);
    assert.ok(took >= SIGNAL_TELL_TIMEOUT_MS - 100, `gave up after ${took} ms, before the bound`);
    assert.ok(took < SIGNAL_TELL_TIMEOUT_MS + 1_000, `held the post ${took} ms`);
  }
  assert.equal(heeded, 1, "the request is told to stop");
  assert.deepEqual(t.logs.filter((line) => line.startsWith("signal tell")), [
    `signal tell ${atlas.memberId}: TimeoutError`,
    `signal tell ${atlas.memberId}: TimeoutError`,
  ]);
  assert.equal(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null);

  // The reading was relayed to the consoles all the same.
  const cached = (await call(t, "GET", "/api/state")).body["cached"] as Record<string, Array<{ type: string }>>;
  assert.deepEqual(cached[atlas.memberId]!.map((e) => e.type), ["usage-update"]);
});

test("a retired member's last telling is forgotten with it", async () => {
  const t = tellingPlatform();
  const atlas = await enrollMachine(t, "max-1");
  await post(t, atlas.token, [reading(t, BOTH)]);
  assert.notEqual(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null);
  await call(t, "DELETE", `/api/fleet/${atlas.memberId}`);
  assert.equal(await t.table.get(`TOLD#${atlas.memberId}`, "signal-quota"), null);
});
