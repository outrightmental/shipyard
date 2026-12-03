import test from "node:test";
import assert from "node:assert/strict";
import { Api, ApiError } from "../src/dashboard/console/api.js";
import {
  authorizeUrl,
  browserEnv,
  CALLBACK_PATH,
  checkCallback,
  createAuth,
  decodeClaims,
  endSessionUrl,
  GO_AGAIN_AFTER_MS,
  idTokenAnswers,
  isCallbackPath,
  isExpired,
  isExpiring,
  LEGACY_SESSION_KEY,
  mayGoAgain,
  operatorOf,
  pkceChallenge,
  randomToken,
  readCallback,
  redirectUriOf,
  returnHash,
  ROUTE_KEPT_MS,
  ROUTES_KEY,
  SESSION_KEY,
  sessionFromTokens,
  SIGN_IN_KEY,
  SIGNED_OUT_KEY,
  WENT_KEY,
  type Auth,
  type AuthEnv,
  type Session,
  type SignInAttempt,
} from "../src/dashboard/console/auth.js";
import type { OidcConfig } from "../src/dashboard/console/config.js";
import { GITHUB_RETURN_KEY, sortReturn } from "../src/dashboard/console/returns.js";

/**
 * The console as a client of Outright Mental ID: the pure parts of the
 * sign-in, and the session itself run against a browser made of memory and a
 * provider that answers from a script.
 */

const NOW = Date.parse("2026-12-02T12:00:00Z");
const OIDC: OidcConfig = { issuer: "https://identity.test", clientId: "shipyard", redirectUri: "https://shipyard.test/auth/callback", scope: "openid profile email offline_access" };

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A token only as the console reads one: its claims, unsigned. */
const jwt = (claims: Record<string, unknown>): string => `h.${b64(claims)}.s`;
const accessClaims = (expMs: number, more: Record<string, unknown> = {}) => ({
  iss: OIDC.issuer, aud: "shipyard", sub: "om_01HZXOPERATOR", email: "operator@example.com", call_sign: "Roger", exp: Math.floor(expMs / 1000), ...more,
});

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null { return this.items.get(key) ?? null; }
  setItem(key: string, value: string): void { this.items.set(key, value); }
  removeItem(key: string): void { this.items.delete(key); }
}

interface Posted { url: string; form: Record<string, string> }

/** A browser tab: its two storages, where it was sent, and a provider answering from `answer`. */
function tab(options: { storage?: MemoryStorage; tabStorage?: MemoryStorage; hash?: string } = {}) {
  const storage = options.storage ?? new MemoryStorage();
  const tabStorage = options.tabStorage ?? new MemoryStorage();
  const state = {
    nowMs: NOW,
    went: [] as string[],
    address: null as string | null,
    posted: [] as Posted[],
    failures: [] as string[],
    storageListeners: [] as Array<(key: string | null) => void>,
    restoredListeners: [] as Array<() => void>,
    reloads: 0,
    /** What the provider answers a POST with: a body, or `{ status, body }`. */
    answer: (_posted: Posted): unknown => ({}),
  };
  const env: AuthEnv = {
    storage,
    tabStorage,
    location: { origin: "https://shipyard.test", hash: options.hash ?? "", assign: (url) => { state.went.push(url); }, reload: () => { state.reloads++; } },
    replaceAddress: (url) => { state.address = url; },
    fetch: (async (url: string, init: { body: string }) => {
      const posted = { url: String(url), form: Object.fromEntries(new URLSearchParams(init.body)) };
      state.posted.push(posted);
      const answer = state.answer(posted) as { status?: number; body?: unknown };
      if (typeof answer.status === "number") return Response.json(answer.body ?? {}, { status: answer.status });
      return Response.json(answer);
    }) as unknown as typeof fetch,
    now: () => state.nowMs,
    lock: (_name, fn) => fn(),
    onStorage: (listener) => { state.storageListeners.push(listener); },
    onRestored: (listener) => { state.restoredListeners.push(listener); },
    onFailure: (message) => { state.failures.push(message); },
  };
  const kept = (): SignInAttempt => JSON.parse(tabStorage.getItem(SIGN_IN_KEY) ?? "null") as SignInAttempt;
  const session = (): Session | null => JSON.parse(storage.getItem(SESSION_KEY) ?? "null") as Session | null;
  return { env, storage, tabStorage, state, kept, session };
}

/** A session already in the browser, its access token expiring at `expMs`. */
function keepSession(storage: MemoryStorage, expMs: number, more: Partial<Session> = {}): Session {
  const session: Session = {
    accessToken: jwt(accessClaims(expMs)), idToken: jwt({ sub: "om_01HZXOPERATOR" }), refreshToken: "refresh-1", expiresAt: expMs, operator: null, ...more,
  };
  storage.setItem(SESSION_KEY, JSON.stringify(session));
  return session;
}

// ── The pure parts ───────────────────────────────────────────────────────────

test("a PKCE challenge is the SHA-256 of its verifier, and every state, nonce and verifier is its own", async () => {
  // RFC 7636, appendix B.
  assert.equal(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  const made = new Set(Array.from({ length: 50 }, () => randomToken()));
  assert.equal(made.size, 50);
  for (const token of made) assert.match(token, /^[A-Za-z0-9_-]{43}$/);
});

test("a sign-in asks Outright Mental ID for a code, with PKCE, for this client and its one callback address", () => {
  const url = new URL(authorizeUrl(OIDC, redirectUriOf(OIDC, "https://shipyard.test"), { state: "st", nonce: "no" }, "challenge"));
  assert.equal(`${url.origin}${url.pathname}`, "https://identity.test/oauth/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code", response_mode: "query", client_id: "shipyard", redirect_uri: "https://shipyard.test/auth/callback",
    scope: "openid profile email offline_access", state: "st", nonce: "no", code_challenge: "challenge", code_challenge_method: "S256",
  });
  // With no address in config.json, the callback is this origin's own.
  assert.equal(redirectUriOf({ ...OIDC, redirectUri: null }, "http://127.0.0.1:3939/"), `http://127.0.0.1:3939${CALLBACK_PATH}`);

  const out = new URL(endSessionUrl(OIDC, OIDC.redirectUri!, "the-id-token"));
  assert.equal(`${out.origin}${out.pathname}`, "https://identity.test/oauth/end-session");
  assert.deepEqual(Object.fromEntries(out.searchParams), { client_id: "shipyard", post_logout_redirect_uri: "https://shipyard.test/", id_token_hint: "the-id-token" });
  assert.equal(new URL(endSessionUrl(OIDC, OIDC.redirectUri!, null)).searchParams.has("id_token_hint"), false);
});

test("a callback is believed only with this tab's state and the issuer's own name on it", () => {
  const kept: SignInAttempt = { state: "st", nonce: "no", verifier: "ve", returnTo: "#/fleet", at: NOW };
  const answer = (query: string) => checkCallback(readCallback(query), kept, OIDC.issuer);
  assert.deepEqual(answer("?code=c1&state=st&iss=https%3A%2F%2Fidentity.test"), { code: "c1" });
  assert.match((answer("?code=c1&state=other&iss=https%3A%2F%2Fidentity.test") as { error: string }).error, /does not match/);
  assert.match((answer("?code=c1&iss=https%3A%2F%2Fidentity.test") as { error: string }).error, /does not match/);
  // The right state from the wrong issuer, or from no named issuer at all (RFC 9207).
  assert.match((answer("?code=c1&state=st&iss=https%3A%2F%2Fevil.test") as { error: string }).error, /did not come from Outright Mental ID/);
  assert.match((answer("?code=c1&state=st") as { error: string }).error, /did not come from Outright Mental ID/);
  assert.match((answer("?state=st&iss=https%3A%2F%2Fidentity.test") as { error: string }).error, /no code/);
  assert.match((answer("?error=access_denied&state=st&iss=https%3A%2F%2Fidentity.test") as { error: string }).error, /no access to Shipyard/);
  assert.match((answer("?error=login_required&error_description=nope&state=st&iss=https%3A%2F%2Fidentity.test") as { error: string }).error, /login_required: nope/);
  // An error is believed no sooner than a code: the state is checked first.
  assert.match((answer("?error=access_denied&state=other") as { error: string }).error, /does not match/);
  assert.match((checkCallback(readCallback("?code=c1&state=st&iss=https%3A%2F%2Fidentity.test"), null, OIDC.issuer) as { error: string }).error, /not started from this browser tab/);
});

test("the provider's answer and GitHub's are told apart by the path, and neither is ever handed the other's code", () => {
  const storage = new MemoryStorage();
  // Outright Mental ID, on its own path: the query is the sign-in's, and nothing is kept as GitHub's.
  assert.deepEqual(sortReturn("/auth/callback", "?code=oidc-code&state=oidc-state&iss=x", storage), { callback: "?code=oidc-code&state=oidc-state&iss=x", github: null });
  assert.equal(storage.getItem(GITHUB_RETURN_KEY), null);
  assert.equal(sortReturn("/auth/callback/", "?code=c&state=s", storage).github, null);

  // GitHub, on the front page: the same two names in the query, and it is never a sign-in's.
  assert.deepEqual(sortReturn("/", "?code=gh-code&state=gh-state", storage), { callback: null, github: { code: "gh-code", state: "gh-state" } });
  assert.deepEqual(sortReturn("/", "?installation_id=7&setup_action=install", new MemoryStorage()), { callback: null, github: { installed: true } });
  assert.deepEqual(sortReturn("/", "", new MemoryStorage()), { callback: null, github: null });

  // GitHub came back to a tab that had to sign in first: its code waits out the sign-in, and is still GitHub's after it.
  assert.deepEqual(sortReturn("/auth/callback", "?code=oidc-code&state=oidc-state", storage), {
    callback: "?code=oidc-code&state=oidc-state", github: { code: "gh-code", state: "gh-state" },
  });

  assert.equal(isCallbackPath("/auth/callback"), true);
  for (const path of ["/", "", "/auth", "/auth/callback/x", "/api/auth/callback", "/AUTH/CALLBACK", null]) assert.equal(isCallbackPath(path), false, String(path));
});

test("a finished sign-in returns to a console route and to nothing else that was kept", () => {
  assert.equal(returnHash("#/fleet"), "#/fleet");
  assert.equal(returnHash("#/repositories?x=1"), "#/repositories?x=1");
  for (const kept of ["", "#", "#state=abc", "https://evil.test/", "//evil.test", "/auth/callback", null, undefined]) assert.equal(returnHash(kept), "", String(kept));
});

test("the session is read from the tokens: the access token's expiry, the operator by call sign, the newest refresh token", () => {
  const claims = accessClaims(NOW + 900_000);
  const access = jwt(claims);
  assert.deepEqual(decodeClaims(access), claims);
  assert.equal(decodeClaims("nonsense"), null);

  const session = sessionFromTokens({ access_token: access, id_token: "the-id-token", refresh_token: "r1", expires_in: 900 }, NOW);
  assert.equal(session?.accessToken, access);
  assert.equal(session?.expiresAt, claims.exp * 1000);
  assert.deepEqual(session?.operator, { sub: "om_01HZXOPERATOR", email: "operator@example.com", name: "Roger" });
  assert.deepEqual(operatorOf({ sub: "om_1", email: "a@example.com" }), { sub: "om_1", email: "a@example.com", name: "a@example.com" });
  assert.deepEqual(operatorOf({ sub: "om_1" }), { sub: "om_1", email: null, name: "om_1" });
  assert.equal(operatorOf({}), null);

  // A refresh answers a new refresh token, which replaces the one in hand; the id token is kept.
  const next = sessionFromTokens({ access_token: access, refresh_token: "r2" }, NOW, session);
  assert.equal(next?.refreshToken, "r2");
  assert.equal(next?.idToken, "the-id-token");
  // An answer with no access token is no session, whatever else it carries.
  assert.equal(sessionFromTokens({ id_token: "the-id-token", refresh_token: "r3" }, NOW), null);
  // A token the console cannot read lasts as long as the provider said.
  assert.equal(sessionFromTokens({ access_token: "opaque", expires_in: 120 }, NOW)?.expiresAt, NOW + 120_000);

  assert.equal(isExpiring(session, NOW + 900_000 - 60_000), true);
  assert.equal(isExpiring(session, NOW + 900_000 - 60_001), false);
  assert.equal(isExpired(session, NOW + 900_000 - 1), false);
  assert.equal(isExpired(session, NOW + 900_000), true);

  const expected = { issuer: OIDC.issuer, clientId: "shipyard", nonce: "no" };
  assert.equal(idTokenAnswers(jwt({ iss: OIDC.issuer, aud: "shipyard", nonce: "no" }), expected), true);
  assert.equal(idTokenAnswers(jwt({ iss: OIDC.issuer, aud: ["shipyard"], nonce: "no" }), expected), true);
  assert.equal(idTokenAnswers(jwt({ iss: OIDC.issuer, aud: "shipyard", nonce: "another" }), expected), false);
  assert.equal(idTokenAnswers(jwt({ iss: OIDC.issuer, aud: "operations", nonce: "no" }), expected), false);
  assert.equal(idTokenAnswers(jwt({ iss: "https://evil.test", aud: "shipyard", nonce: "no" }), expected), false);
  assert.equal(idTokenAnswers(null, expected), false);
});

test("a tab goes to sign in on its own once, and not again until minutes have passed", () => {
  assert.equal(mayGoAgain(null, NOW), true);
  assert.equal(mayGoAgain(NOW - 5_000, NOW), false);
  assert.equal(mayGoAgain(NOW - GO_AGAIN_AFTER_MS + 1, NOW), false);
  assert.equal(mayGoAgain(NOW - GO_AGAIN_AFTER_MS, NOW), true);
});

// ── The session, against a browser of memory ─────────────────────────────────

test("a browser with no session is sent to Outright Mental ID, and the code it comes back with becomes the session", async () => {
  const t = tab({ hash: "#/fleet" });
  t.storage.setItem(LEGACY_SESSION_KEY, JSON.stringify({ idToken: "cognito", refreshToken: "thirty-days" }));
  const auth = createAuth(OIDC, t.env);
  // What the console kept before Outright Mental ID is gone the moment the new console loads.
  assert.equal(t.storage.getItem(LEGACY_SESSION_KEY), null);

  assert.deepEqual(await auth.start(), { redirected: true });
  assert.equal(t.state.went.length, 1);
  const sent = new URL(t.state.went[0]!);
  const kept = t.kept();
  assert.equal(sent.searchParams.get("state"), kept.state);
  assert.equal(sent.searchParams.get("nonce"), kept.nonce);
  assert.equal(sent.searchParams.get("code_challenge"), await pkceChallenge(kept.verifier));
  assert.equal(kept.returnTo, "#/fleet");
  // The verifier never leaves the tab.
  assert.equal(t.state.went[0]!.includes(kept.verifier), false);

  // The browser comes back: a new page load, the same tab.
  const back = tab({ storage: t.storage, tabStorage: t.tabStorage });
  const access = jwt(accessClaims(NOW + 900_000));
  back.state.answer = () => ({ access_token: access, id_token: jwt({ iss: OIDC.issuer, aud: "shipyard", nonce: kept.nonce, sub: "om_01HZXOPERATOR" }), refresh_token: "refresh-1", expires_in: 900, token_type: "Bearer" });
  const returned = createAuth(OIDC, back.env);
  const outcome = await returned.start(`?code=the-code&state=${kept.state}&iss=${encodeURIComponent(OIDC.issuer)}`);
  assert.deepEqual(outcome, { ok: true, operator: { sub: "om_01HZXOPERATOR", email: "operator@example.com", name: "Roger" } });
  assert.deepEqual(back.state.posted, [{
    url: "https://identity.test/oauth/token",
    form: { grant_type: "authorization_code", code: "the-code", redirect_uri: "https://shipyard.test/auth/callback", client_id: "shipyard", code_verifier: kept.verifier },
  }]);
  // The code is out of the address, the route is back, and the attempt is spent.
  assert.equal(back.state.address, "/#/fleet");
  assert.equal(back.tabStorage.getItem(SIGN_IN_KEY), null);
  // The bearer is the access token.
  assert.equal(await returned.accessToken(), access);
  assert.equal(back.session()?.refreshToken, "refresh-1");
  assert.equal(back.state.went.length, 0);
});

test("a callback that is not this tab's answer signs no one in and redeems nothing", async () => {
  const cases: Array<[string, (kept: SignInAttempt) => string, RegExp]> = [
    ["another state", () => `?code=c&state=forged&iss=${encodeURIComponent(OIDC.issuer)}`, /does not match/],
    ["another issuer", (kept) => `?code=c&state=${kept.state}&iss=https%3A%2F%2Fevil.test`, /did not come from Outright Mental ID/],
    ["no access", (kept) => `?error=access_denied&state=${kept.state}&iss=${encodeURIComponent(OIDC.issuer)}`, /no access to Shipyard/],
  ];
  for (const [name, query, expected] of cases) {
    const t = tab();
    await createAuth(OIDC, t.env).start();
    const back = tab({ storage: t.storage, tabStorage: t.tabStorage });
    const outcome = await createAuth(OIDC, back.env).start(query(t.kept()));
    assert.ok("ok" in outcome && !outcome.ok && expected.test(outcome.error), name);
    assert.equal(back.state.posted.length, 0, name);
    assert.equal(back.session(), null, name);
    // It stops there: a refused answer does not send the browser round again.
    assert.equal(back.state.went.length, 0, name);
    assert.equal(back.state.address, "/", name);
  }

  // A code redeemed for tokens that answer another sign-in (the nonce is not this tab's).
  const t = tab();
  await createAuth(OIDC, t.env).start();
  const back = tab({ storage: t.storage, tabStorage: t.tabStorage });
  back.state.answer = () => ({ access_token: jwt(accessClaims(NOW + 900_000)), id_token: jwt({ iss: OIDC.issuer, aud: "shipyard", nonce: "someone-else's" }), refresh_token: "r" });
  const outcome = await createAuth(OIDC, back.env).start(`?code=c&state=${t.kept().state}&iss=${encodeURIComponent(OIDC.issuer)}`);
  assert.ok("ok" in outcome && !outcome.ok && /not for this sign-in/.test(outcome.error));
  assert.equal(back.session(), null);

  // A callback in a tab that never asked and can keep nothing (no sessionStorage): it could never match an
  // answer of its own, so it stops there instead of asking round and round.
  const stranger = tab();
  (stranger.env as { tabStorage: unknown }).tabStorage = null;
  const strange = await createAuth(OIDC, stranger.env).start(`?code=c&state=s&iss=${encodeURIComponent(OIDC.issuer)}`);
  assert.ok("ok" in strange && !strange.ok && /not started from this browser tab/.test(strange.error));
  assert.equal(stranger.state.went.length, 0);
  assert.equal(stranger.state.posted.length, 0);
});

test("a sign-in finished from the emailed link, in the tab the link opened, signs that tab in with an answer of its own", async () => {
  // The tab that started the sign-in stays on the provider's check-your-email page with the attempt.
  const browser = new MemoryStorage();
  const first = tab({ storage: browser, hash: "#/fleet" });
  assert.deepEqual(await createAuth(OIDC, first.env).start(), { redirected: true });
  const firstKept = first.kept();

  // The emailed link opens a new tab, and the provider finishes the first tab's authorize there: nothing is kept here.
  const linked = tab({ storage: browser });
  const answerToFirst = `?code=first-tab-code&state=${firstKept.state}&iss=${encodeURIComponent(OIDC.issuer)}`;
  assert.deepEqual(await createAuth(OIDC, linked.env).start(answerToFirst), { redirected: true });
  // The other tab's code is not redeemed (this tab has no verifier for it) and is out of the address.
  assert.equal(linked.state.posted.length, 0);
  // The address is cleaned to the route the first tab asked for, which the browser kept under that attempt's state.
  assert.equal(linked.state.address, "/#/fleet");
  // The route is used once, and only the route was ever kept browser-wide: never the verifier or the nonce.
  assert.equal(browser.getItem(ROUTES_KEY)?.includes(firstKept.state), false);
  assert.equal(JSON.stringify([...browser.items]).includes(firstKept.verifier), false);
  assert.equal(JSON.stringify([...browser.items]).includes(firstKept.nonce), false);
  // It asks for itself: the browser is signed in at the provider by now, so this comes straight back.
  assert.equal(linked.state.went.length, 1);
  const sent = new URL(linked.state.went[0]!);
  assert.equal(`${sent.origin}${sent.pathname}`, "https://identity.test/oauth/authorize");
  const kept = linked.kept();
  assert.equal(sent.searchParams.get("state"), kept.state);
  assert.notEqual(kept.state, firstKept.state);
  // Its own attempt returns to the page the person opened, not to the front page.
  assert.equal(kept.returnTo, "#/fleet");

  // Back in the same tab with an answer that is its own.
  const back = tab({ storage: browser, tabStorage: linked.tabStorage });
  const access = jwt(accessClaims(NOW + 900_000));
  back.state.answer = () => ({ access_token: access, id_token: jwt({ iss: OIDC.issuer, aud: "shipyard", nonce: kept.nonce }), refresh_token: "refresh-1" });
  const outcome = await createAuth(OIDC, back.env).start(`?code=own-code&state=${kept.state}&iss=${encodeURIComponent(OIDC.issuer)}`);
  assert.ok("ok" in outcome && outcome.ok);
  assert.equal(back.state.posted[0]!.form["code"], "own-code");
  assert.equal(back.state.posted[0]!.form["code_verifier"], kept.verifier);
  assert.equal(back.state.address, "/#/fleet");
  assert.equal(browser.getItem(ROUTES_KEY), null);

  // An answer that is no tab's, arriving again in a tab that has just gone on its own, stops: once, never round.
  const loop = tab({ tabStorage: linked.tabStorage });
  const stopped = await createAuth(OIDC, loop.env).start(`?code=c&state=s&iss=${encodeURIComponent(OIDC.issuer)}`);
  assert.ok("ok" in stopped && !stopped.ok && /not started from this browser tab/.test(stopped.error));
  assert.equal(loop.state.went.length, 0);

  // An answer whose state does not match the attempt this tab DID keep is still refused outright.
  const forged = tab();
  await createAuth(OIDC, forged.env).start();
  const reload = tab({ storage: forged.storage, tabStorage: forged.tabStorage });
  const refusedOutright = await createAuth(OIDC, reload.env).start(`?code=c&state=forged&iss=${encodeURIComponent(OIDC.issuer)}`);
  assert.ok("ok" in refusedOutright && !refusedOutright.ok && /does not match/.test(refusedOutright.error));
  assert.equal(reload.state.went.length, 0);
});


test("the route a sign-in returns to is kept browser-wide by its state, used once, and never anything but a console route", async () => {
  const browser = new MemoryStorage();
  const answerTo = (state: string) => `?code=c&state=${state}&iss=${encodeURIComponent(OIDC.issuer)}`;
  const routes = (): Record<string, { returnTo: string; at: number }> => JSON.parse(browser.getItem(ROUTES_KEY) ?? "{}");

  // A sign-in for the front page keeps no route; one for a page keeps it under its own state.
  const front = tab({ storage: browser });
  await createAuth(OIDC, front.env).start();
  assert.equal(browser.getItem(ROUTES_KEY), null);
  const first = tab({ storage: browser, hash: "#/repositories" });
  await createAuth(OIDC, first.env).start();
  assert.deepEqual(routes(), { [first.kept().state]: { returnTo: "#/repositories", at: NOW } });

  // The browser signed in meanwhile (the code typed in the first tab): the tab the link opened asks no one,
  // and still lands on the page that was asked for.
  const signedIn = new MemoryStorage();
  const asked = tab({ storage: signedIn, hash: "#/runs" });
  await createAuth(OIDC, asked.env).start();
  keepSession(signedIn, NOW + 900_000);
  const late = tab({ storage: signedIn });
  const outcome = await createAuth(OIDC, late.env).start(answerTo(asked.kept().state));
  assert.ok("ok" in outcome && outcome.ok);
  assert.equal(late.state.went.length, 0);
  assert.equal(late.state.address, "/#/runs");

  // An answer whose state no tab here kept a route for lands on the front page.
  const unknown = tab({ storage: browser });
  await createAuth(OIDC, unknown.env).start(answerTo("no-such-state"));
  assert.equal(unknown.state.address, "/");
  assert.equal(unknown.kept().returnTo, "");
  // A state that is a name every object has is no route either.
  const proto = tab({ storage: browser });
  await createAuth(OIDC, proto.env).start(answerTo("constructor"));
  assert.equal(proto.state.address, "/");

  // What is kept is believed only as a console route: anything else written there goes nowhere.
  browser.setItem(ROUTES_KEY, JSON.stringify({ planted: { returnTo: "//evil.test/", at: NOW }, script: { returnTo: "javascript:alert(1)", at: NOW } }));
  for (const state of ["planted", "script"]) {
    const t = tab({ storage: browser });
    await createAuth(OIDC, t.env).start(answerTo(state));
    assert.equal(t.state.address, "/");
    assert.equal(t.kept().returnTo, "");
  }

  // A route no answer ever came for is stale after an hour: it is not returned to, and the next one kept sweeps it out.
  const stale = new MemoryStorage();
  const old = tab({ storage: stale, hash: "#/fleet" });
  await createAuth(OIDC, old.env).start();
  const oldState = old.kept().state;
  const later = tab({ storage: stale });
  later.state.nowMs = NOW + ROUTE_KEPT_MS;
  await createAuth(OIDC, later.env).start(answerTo(oldState));
  assert.equal(later.state.address, "/");
  const next = tab({ storage: stale, hash: "#/runs" });
  next.state.nowMs = NOW + ROUTE_KEPT_MS;
  await createAuth(OIDC, next.env).start();
  assert.deepEqual(Object.keys(JSON.parse(stale.getItem(ROUTES_KEY)!)), [next.kept().state]);

  // A browser with no room to keep a route still signs in: the attempt is this tab's as before.
  const full = tab({ hash: "#/fleet" });
  full.storage.setItem = () => { throw new Error("QuotaExceededError"); };
  assert.deepEqual(await createAuth(OIDC, full.env).start(), { redirected: true });
  assert.equal(full.kept().returnTo, "#/fleet");
});

test("a sign-in given up at the provider's page is not a refusal: the tab goes again when it is opened again", async () => {
  const t = tab();
  assert.deepEqual(await createAuth(OIDC, t.env).start(), { redirected: true });
  assert.notEqual(t.tabStorage.getItem(WENT_KEY), null);
  const firstState = t.kept().state;

  // Back to Shipyard two minutes later without having signed in (Back, or the address typed again): no callback came.
  const again = tab({ storage: t.storage, tabStorage: t.tabStorage });
  again.state.nowMs = NOW + 2 * 60_000;
  assert.deepEqual(await createAuth(OIDC, again.env).start(), { redirected: true });
  assert.equal(again.state.went.length, 1);
  assert.notEqual(again.kept().state, firstState);
  assert.equal(again.state.failures.length, 0);

  // The same tab, once an answer did come back and was spent, and the session is gone again at once: that is going round.
  const kept = again.kept();
  const back = tab({ storage: t.storage, tabStorage: t.tabStorage });
  back.state.nowMs = NOW + 2 * 60_000 + 5_000;
  back.state.answer = () => ({ access_token: jwt(accessClaims(back.state.nowMs + 900_000)), id_token: jwt({ iss: OIDC.issuer, aud: "shipyard", nonce: kept.nonce }), refresh_token: "r" });
  const signedIn = createAuth(OIDC, back.env);
  assert.ok("ok" in await signedIn.start(`?code=c&state=${kept.state}&iss=${encodeURIComponent(OIDC.issuer)}`));
  back.storage.removeItem(SESSION_KEY);
  const round = tab({ storage: t.storage, tabStorage: t.tabStorage });
  round.state.nowMs = back.state.nowMs + 5_000;
  const outcome = await createAuth(OIDC, round.env).start();
  assert.ok("ok" in outcome && !outcome.ok && /still would not take the sign-in/.test(outcome.error));
  assert.equal(round.state.went.length, 0);
});

test("the access token is refreshed a minute before it expires, once, and the rotated refresh token replaces the old", async () => {
  const t = tab();
  const first = keepSession(t.storage, NOW + 900_000);
  const auth = createAuth(OIDC, t.env);
  assert.deepEqual(await auth.start(), { ok: true, operator: { sub: "om_01HZXOPERATOR", email: "operator@example.com", name: "Roger" } });
  assert.equal(await auth.accessToken(), first.accessToken);
  assert.equal(t.state.posted.length, 0);

  t.state.nowMs = NOW + 900_000 - 59_000;
  const second = jwt(accessClaims(t.state.nowMs + 900_000));
  t.state.answer = () => ({ access_token: second, refresh_token: "refresh-2", expires_in: 900 });
  // Everything that asks while the refresh is under way waits on the one refresh.
  assert.deepEqual(await Promise.all([auth.accessToken(), auth.accessToken(), auth.accessToken()]), [second, second, second]);
  assert.deepEqual(t.state.posted, [{ url: "https://identity.test/oauth/token", form: { grant_type: "refresh_token", refresh_token: "refresh-1", client_id: "shipyard" } }]);
  assert.equal(t.session()?.refreshToken, "refresh-2");
  // The id token is kept for sign-out.
  assert.equal(t.session()?.idToken, first.idToken);

  // The next refresh spends the new one, never the old.
  t.state.nowMs += 900_000;
  const third = jwt(accessClaims(t.state.nowMs + 900_000));
  t.state.answer = () => ({ access_token: third, refresh_token: "refresh-3", expires_in: 900 });
  assert.equal(await auth.accessToken(), third);
  assert.equal(t.state.posted[1]!.form["refresh_token"], "refresh-2");
});

test("a tab that waited for another tab's refresh takes its answer and spends no refresh token of its own", async () => {
  const t = tab();
  keepSession(t.storage, NOW + 30_000);
  const auth = createAuth(OIDC, t.env);
  // By the time this tab holds the lock, the other has refreshed and written the browser's session.
  const fresh = keepSession(new MemoryStorage(), NOW + 900_000, { refreshToken: "refresh-2" });
  t.env.lock = async (_name, fn) => {
    t.storage.setItem(SESSION_KEY, JSON.stringify(fresh));
    return fn();
  };
  assert.equal(await auth.accessToken(), fresh.accessToken);
  assert.equal(t.state.posted.length, 0);
});

test("the provider out of reach ends nothing: the token in hand serves until it expires", async () => {
  const t = tab();
  const kept = keepSession(t.storage, NOW + 30_000);
  t.state.answer = () => ({ status: 503, body: { error: "temporarily_unavailable" } });
  const auth = createAuth(OIDC, t.env);
  assert.deepEqual(await auth.start(), { ok: true, operator: { sub: "om_01HZXOPERATOR", email: "operator@example.com", name: "Roger" } });
  await assert.rejects(auth.accessToken());
  assert.equal(t.session()?.accessToken, kept.accessToken);
  assert.equal(t.state.went.length, 0);
});

test("a refresh the provider refuses ends the session and goes to sign in again once, then stops and says so", async () => {
  const t = tab({ hash: "#/repositories" });
  keepSession(t.storage, NOW + 30_000);
  t.state.answer = () => ({ status: 400, body: { error: "invalid_grant", error_description: "the session ended" } });
  const auth = createAuth(OIDC, t.env);
  assert.equal(await auth.accessToken(), null);
  // The page leaves a moment later: the challenge is hashed first.
  for (let tries = 0; tries < 100 && t.state.went.length === 0; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(t.session(), null);
  // Once: to authorize, to come back where it was.
  assert.equal(t.state.went.length, 1);
  assert.ok(t.state.went[0]!.startsWith("https://identity.test/oauth/authorize?"));
  assert.equal(t.kept().returnTo, "#/repositories");
  // Asking again on the same page sends it nowhere else.
  assert.deepEqual(await auth.lapsed(), { redirected: true });
  assert.equal(t.state.went.length, 1);

  // It came back signed in (the answer spent the kept attempt), and seconds later the session lapsed again: the same refusal, going round.
  const answered = t.kept();
  const came = tab({ storage: t.storage, tabStorage: t.tabStorage });
  came.state.nowMs = NOW + 10_000;
  came.state.answer = () => ({ access_token: jwt(accessClaims(came.state.nowMs + 30_000)), id_token: jwt({ iss: OIDC.issuer, aud: "shipyard", nonce: answered.nonce }), refresh_token: "refresh-2" });
  assert.ok("ok" in await createAuth(OIDC, came.env).start(`?code=c&state=${answered.state}&iss=${encodeURIComponent(OIDC.issuer)}`));
  assert.equal(came.tabStorage.getItem(SIGN_IN_KEY), null);
  const again = tab({ storage: t.storage, tabStorage: t.tabStorage });
  again.state.nowMs = NOW + 20_000;
  keepSession(again.storage, again.state.nowMs + 30_000, { refreshToken: "refresh-2" });
  again.state.answer = t.state.answer;
  const second = createAuth(OIDC, again.env);
  const outcome = await second.start();
  assert.ok("ok" in outcome && !outcome.ok && /still would not take the sign-in/.test(outcome.error));
  assert.equal(again.state.went.length, 0);
  assert.equal(again.state.failures.length, 1);
  // Someone pressing Sign in again is not the tab going on its own: that always goes.
  assert.deepEqual(await second.signIn(), { redirected: true });
  assert.equal(again.state.went.length, 1);

  // Had the platform taken a call in between, the lapse would be a new one, and the tab would go once more.
  const later = tab({ storage: new MemoryStorage(), tabStorage: t.tabStorage });
  later.state.nowMs = NOW + 40_000;
  keepSession(later.storage, later.state.nowMs + 900_000);
  const third = createAuth(OIDC, later.env);
  third.accepted();
  assert.deepEqual(await third.lapsed("#/fleet"), { redirected: true });
  assert.equal(later.state.went.length, 1);
});

test("signing out revokes the refresh token, clears the browser, and ends the session at Outright Mental ID", async () => {
  const t = tab();
  const kept = keepSession(t.storage, NOW + 900_000);
  const auth = createAuth(OIDC, t.env);
  const seen: Array<string | null> = [];
  auth.onChange((operator) => seen.push(operator?.name ?? null));
  await auth.signOut();
  assert.deepEqual(t.state.posted, [{ url: "https://identity.test/oauth/revoke", form: { token: "refresh-1", client_id: "shipyard" } }]);
  assert.equal(t.session(), null);
  assert.deepEqual(seen, [null]);
  assert.equal(t.state.went.length, 1);
  const out = new URL(t.state.went[0]!);
  assert.equal(`${out.origin}${out.pathname}`, "https://identity.test/oauth/end-session");
  assert.equal(out.searchParams.get("id_token_hint"), kept.idToken);
  assert.equal(out.searchParams.get("post_logout_redirect_uri"), "https://shipyard.test/");

  // Back on the console's front page, the tab says it is signed out; it does not sign straight back in.
  const back = tab({ storage: t.storage, tabStorage: t.tabStorage });
  const returned = createAuth(OIDC, back.env);
  assert.deepEqual(await returned.start(), { signedOut: true });
  assert.equal(back.state.went.length, 0);
  // Until someone asks to.
  assert.deepEqual(await returned.signIn(), { redirected: true });
  assert.equal(back.tabStorage.getItem(SIGNED_OUT_KEY), null);
});

test("a tab follows the browser's session: signed out in another tab, it stops without going to the provider", async () => {
  const t = tab();
  keepSession(t.storage, NOW + 900_000);
  const auth = createAuth(OIDC, t.env);
  await auth.start();
  // Another tab refreshed: this one sends the newer token from then on.
  const newer = keepSession(t.storage, NOW + 1_800_000, { refreshToken: "refresh-2" });
  for (const listener of t.state.storageListeners) listener(SESSION_KEY);
  assert.equal(await auth.accessToken(), newer.accessToken);
  // Another tab signed out.
  t.storage.removeItem(SESSION_KEY);
  for (const listener of t.state.storageListeners) listener(SESSION_KEY);
  assert.equal(auth.operator, null);
  assert.deepEqual(t.state.went, ["/"]);
  assert.equal(t.tabStorage.getItem(SIGNED_OUT_KEY), "1");
});

test("a page the browser brings back whole, after Back from the provider or from signing out, loads again", async () => {
  // Sent to sign in, the page is leaving: asked again it only says so, and goes nowhere.
  const t = tab();
  const auth = createAuth(OIDC, t.env);
  assert.deepEqual(await auth.start(), { redirected: true });
  assert.deepEqual(await auth.signIn(), { redirected: true });
  assert.equal(t.state.went.length, 1);
  // Back from the provider's page restores it in that state. It loads again instead of staying there.
  assert.equal(t.state.reloads, 0);
  assert.equal(t.state.restoredListeners.length, 1);
  for (const listener of t.state.restoredListeners) listener();
  assert.equal(t.state.reloads, 1);
  // The load that follows goes to sign in afresh: the trip given up was no refusal.
  const again = tab({ storage: t.storage, tabStorage: t.tabStorage });
  assert.deepEqual(await createAuth(OIDC, again.env).start(), { redirected: true });
  assert.equal(again.state.went.length, 1);

  // Signed out, the page left for the provider's signed-out page. Back restores it, and it loads again.
  const out = tab();
  keepSession(out.storage, NOW + 900_000);
  const signedIn = createAuth(OIDC, out.env);
  await signedIn.start();
  await signedIn.signOut();
  for (const listener of out.state.restoredListeners) listener();
  assert.equal(out.state.reloads, 1);
  // That load says the browser is signed out, with a way to sign in.
  const after = tab({ storage: out.storage, tabStorage: out.tabStorage });
  assert.deepEqual(await createAuth(OIDC, after.env).start(), { signedOut: true });
});

test("in the browser, only a page shown from the back/forward cache counts as brought back", () => {
  const scope = globalThis as unknown as Record<string, unknown>;
  const had = { add: Object.getOwnPropertyDescriptor(scope, "addEventListener"), location: Object.getOwnPropertyDescriptor(scope, "location") };
  const heard = new Map<string, (event: unknown) => void>();
  Object.defineProperty(scope, "addEventListener", { configurable: true, writable: true, value: (type: string, listener: (event: unknown) => void) => { heard.set(type, listener); } });
  Object.defineProperty(scope, "location", { configurable: true, writable: true, value: { origin: "https://shipyard.test", hash: "", assign: () => undefined, reload: () => undefined } });
  try {
    let restored = 0;
    browserEnv().onRestored(() => { restored++; });
    const pageshow = heard.get("pageshow");
    assert.ok(pageshow, "the page listens for pageshow");
    // An ordinary load shows the page too, and is not a restore: loading again there would never end.
    pageshow({ persisted: false });
    assert.equal(restored, 0);
    pageshow({ persisted: true });
    assert.equal(restored, 1);
  } finally {
    for (const [name, descriptor] of [["addEventListener", had.add], ["location", had.location]] as const) {
      if (descriptor) Object.defineProperty(scope, name, descriptor);
      else delete scope[name];
    }
  }
});

// ── The console's calls ──────────────────────────────────────────────────────

/** An `Auth` the Api can be watched through. */
function watchedAuth(tokens: { first: string | null; renewed: string | null }) {
  const seen = { renewed: [] as string[], lapsed: 0, accepted: 0 };
  const auth = {
    accessToken: async () => tokens.first,
    renew: async (refused: string) => { seen.renewed.push(refused); return tokens.renewed; },
    lapsed: async () => { seen.lapsed++; return { redirected: true }; },
    accepted: () => { seen.accepted++; },
  } as unknown as Auth;
  return { auth, seen };
}

test("a call the platform refuses is tried once more with a newer token, and only then is the session given up", async () => {
  const bearers: string[] = [];
  const platform = (taken: string[]) => (async (_url: string, init: { headers: Record<string, string> }) => {
    const bearer = init.headers["authorization"]!;
    bearers.push(bearer);
    return taken.includes(bearer) ? Response.json({ ok: true, answer: 42 }) : Response.json({ message: "Unauthorized" }, { status: 401 });
  }) as unknown as typeof fetch;

  // The token in hand was stale; the newer one is taken.
  const stale = watchedAuth({ first: "old", renewed: "new" });
  assert.deepEqual(await new Api("/api", stale.auth, platform(["Bearer new"])).get("/state"), { ok: true, answer: 42 });
  assert.deepEqual(bearers, ["Bearer old", "Bearer new"]);
  assert.deepEqual(stale.seen, { renewed: ["old"], lapsed: 0, accepted: 1 });

  // A fresh token refused too: the platform does not take this session.
  const refused = watchedAuth({ first: "old", renewed: "new" });
  await assert.rejects(new Api("/api", refused.auth, platform([])).get("/state"), (error: ApiError) => error.status === 401 && error.code === "NOT_SIGNED_IN");
  assert.deepEqual(refused.seen, { renewed: ["old"], lapsed: 1, accepted: 0 });

  // No newer token to be had, and no token at all.
  const spent = watchedAuth({ first: "old", renewed: null });
  await assert.rejects(new Api("/api", spent.auth, platform([])).get("/state"), (error: ApiError) => error.code === "NOT_SIGNED_IN");
  assert.equal(spent.seen.lapsed, 1);
  const none = watchedAuth({ first: null, renewed: null });
  const before = bearers.length;
  await assert.rejects(new Api("/api", none.auth, platform([])).get("/state"), (error: ApiError) => error.code === "NOT_SIGNED_IN");
  assert.equal(bearers.length, before);
  assert.equal(none.seen.lapsed, 1);

  // A refusal that is not about who is asking is not a reason to sign in again.
  const fine = watchedAuth({ first: "new", renewed: null });
  const conflict = (async () => Response.json({ ok: false, code: "X", error: "no" }, { status: 409 })) as unknown as typeof fetch;
  await assert.rejects(new Api("/api", fine.auth, conflict).get("/state"), (error: ApiError) => error.status === 409);
  assert.deepEqual(fine.seen, { renewed: [], lapsed: 0, accepted: 1 });
});
