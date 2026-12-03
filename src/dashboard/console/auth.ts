import type { OidcConfig } from './config.js';

/**
 * Who is signed in: Outright Mental ID, the studio's one account, and nothing
 * else. The console is a public OpenID Connect client of it (authorization
 * code with PKCE, no secret, nothing from npm), and it keeps no sign-in pages
 * and no list of people of its own: whether an account may open Shipyard is
 * decided at the provider, and a token issued for this client is the proof.
 *
 *   sign in    → the whole page goes to `${issuer}/oauth/authorize`. The state,
 *                the nonce, the PKCE verifier and the hash to return to are
 *                kept in this tab's sessionStorage. A browser already signed
 *                in there comes straight back, without a page being shown.
 *   callback   → `/auth/callback?code=…&state=…&iss=…`, a path of its own so it
 *                is never mistaken for what GitHub sends back to `/` (main.ts).
 *                The state must be the kept one and `iss` the issuer; the code
 *                is exchanged at `/oauth/token` with the verifier; the tokens
 *                go in localStorage and the address is cleaned at once.
 *   another tab→ a sign-in finished from the emailed link comes back in the
 *                tab the link opened, which kept no attempt. Its code is not
 *                redeemed (there is no verifier for it); the tab asks again,
 *                and the browser, signed in by now, comes straight back with
 *                an answer that is this tab's own. The route the first tab
 *                asked for is kept browser-wide under the attempt's state
 *                (`ROUTES_KEY`), so the tab the link opened returns to it.
 *   requests   → the ACCESS token is the bearer on every call and on the
 *                socket. It lasts fifteen minutes and is refreshed a minute
 *                before it expires. The refresh token rotates: each use
 *                answers a new one, which replaces the old at once, and an old
 *                one used again ends them all.
 *   lapsed     → a refresh the provider refuses (`invalid_grant`), or a 401
 *                from the platform for a token just refreshed, sends the page
 *                to authorize again, once. If that brings it back to the same
 *                refusal before the platform has taken a single call, it stops
 *                and says so (`mayGoAgain`), so nothing goes round for ever.
 *                A trip that never came back (the attempt is still kept) was
 *                given up, not refused, and does not count.
 *   sign out   → the refresh token is revoked, the session cleared, and the
 *                browser sent to `${issuer}/oauth/end-session`.
 *   restored   → Back from one of the provider's own pages (its sign-in page,
 *                its no-access page, its signed-out page) can bring this page
 *                back whole from the back/forward cache, as it was left: on
 *                its way out, with nothing to press. A page shown that way
 *                (`pageshow` with `persisted`) loads again, so who is signed
 *                in is settled afresh.
 *
 * The session is the browser's, not the tab's: every console tab reads the one
 * in localStorage and follows it (the `storage` event) as another tab signs
 * in, refreshes or signs out. One tab at a time refreshes (a Web Lock), and
 * the tabs waiting on it take its answer, so each refresh token is used once.
 */

/** The browser's session, in localStorage: every tab shares it. */
export const SESSION_KEY = 'shipyard.console.id-session';
/** Where the console kept its session before Outright Mental ID. Removed on sight: it held a long-lived refresh token. */
export const LEGACY_SESSION_KEY = 'shipyard.console.session';
/** This tab's sign-in attempt (state, nonce, verifier, the hash to return to), in sessionStorage. */
export const SIGN_IN_KEY = 'shipyard.console.sign-in';
/**
 * The route each sign-in under way returns to, by its state, in localStorage: `{ [state]: { returnTo, at } }`.
 * Only the route is kept browser-wide, never the verifier, so a tab that did not start a sign-in can return
 * to the page that was asked for and still cannot redeem a code.
 */
export const ROUTES_KEY = 'shipyard.console.sign-in-routes';
/** A kept route is dropped after this long: twice as long as the provider keeps a sign-in open. */
export const ROUTE_KEPT_MS = 60 * 60_000;
/** When this tab last went to authorize without being asked to, in sessionStorage. */
export const WENT_KEY = 'shipyard.console.sign-in-went';
/** Written and read back to learn whether this tab can keep anything at all, in sessionStorage. */
export const PROBE_KEY = 'shipyard.console.probe';
/** What a callback is refused with in a tab that kept no sign-in attempt. */
export const NO_ATTEMPT = 'the sign-in was not started from this browser tab';
/** Set in a tab when the browser signed out, so the tab says so instead of signing in again. */
export const SIGNED_OUT_KEY = 'shipyard.console.signed-out';
/** The Web Lock a tab holds while it refreshes the session. */
export const REFRESH_LOCK = 'shipyard.console.refresh';
/** A token this close to expiry is refreshed before it is used. */
export const REFRESH_AHEAD_MS = 60_000;
/** How long sign-out waits for the refresh token to be revoked before it leaves anyway. */
export const REVOKE_WAIT_MS = 3_000;
/** A tab goes to authorize on its own at most once in this long. */
export const GO_AGAIN_AFTER_MS = 5 * 60_000;
/** The one path the provider sends the browser back to. */
export const CALLBACK_PATH = '/auth/callback';

export interface Operator {
  sub: string;
  email: string | null;
  /** What to call them: the call sign they chose at Outright Mental ID, else the address. */
  name: string;
}

export interface Session {
  /** The bearer: an access token issued for this client. */
  accessToken: string;
  /** Kept only to tell the provider whose session to end at sign-out. */
  idToken: string | null;
  refreshToken: string | null;
  /** Epoch millis the access token expires. */
  expiresAt: number;
  operator: Operator | null;
}

/** What the token endpoint answers. */
export interface Tokens {
  access_token?: string | null;
  id_token?: string | null;
  refresh_token?: string | null;
  expires_in?: string | number | null;
}

/** A sign-in attempt, as this tab keeps it while the browser is away. */
export interface SignInAttempt {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  at: number;
}

// ── The pure parts ───────────────────────────────────────────────────────────

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** `bytes` random bytes, base64url: a state, a nonce, a PKCE verifier (32 bytes is 43 characters). */
export function randomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return base64Url(buffer);
}

/** The S256 challenge of a PKCE verifier (RFC 7636): base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

const trimSlash = (value: string): string => value.replace(/\/+$/, '');

/** The provider's endpoints. They are part of its contract, so they are not discovered at run time. */
export const endpoints = (issuer: string) => {
  const base = trimSlash(issuer);
  return {
    authorize: `${base}/oauth/authorize`,
    token: `${base}/oauth/token`,
    revoke: `${base}/oauth/revoke`,
    endSession: `${base}/oauth/end-session`,
  };
};

/** Where the provider sends the browser back to: what config.json names, else this origin's callback path. */
export const redirectUriOf = (oidc: OidcConfig, origin: string): string => oidc.redirectUri ?? `${trimSlash(origin)}${CALLBACK_PATH}`;

/** The address a sign-in goes to. */
export function authorizeUrl(oidc: OidcConfig, redirectUri: string, attempt: Pick<SignInAttempt, 'state' | 'nonce'>, challenge: string): string {
  return `${endpoints(oidc.issuer).authorize}?${new URLSearchParams({
    response_type: 'code',
    response_mode: 'query',
    client_id: oidc.clientId,
    redirect_uri: redirectUri,
    scope: oidc.scope,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()}`;
}

/** The address a sign-out goes to: the provider ends its own session and returns to the console's front page. */
export function endSessionUrl(oidc: OidcConfig, redirectUri: string, idToken: string | null): string {
  let home = '';
  try { home = `${new URL(redirectUri).origin}/`; } catch { /* a redirect address that is no URL: the provider shows its own signed-out page */ }
  return `${endpoints(oidc.issuer).endSession}?${new URLSearchParams({
    client_id: oidc.clientId,
    ...(home ? { post_logout_redirect_uri: home } : {}),
    ...(idToken ? { id_token_hint: idToken } : {}),
  }).toString()}`;
}

/** True on the one path the provider answers a sign-in on. GitHub's returns come to `/`, never here. */
export const isCallbackPath = (pathname: string | null | undefined): boolean => trimSlash(String(pathname ?? '')) === CALLBACK_PATH;

/** What the provider said in the callback's query. */
export interface CallbackAnswer {
  code: string | null;
  state: string | null;
  iss: string | null;
  error: string | null;
  errorDescription: string | null;
}

export function readCallback(search: string | null | undefined): CallbackAnswer {
  const query = new URLSearchParams(String(search ?? ''));
  return {
    code: query.get('code'),
    state: query.get('state'),
    iss: query.get('iss'),
    error: query.get('error'),
    errorDescription: query.get('error_description'),
  };
}

/**
 * Whether a callback is the answer to this tab's sign-in: the code to redeem,
 * or why not. The state is checked before anything the answer says is
 * believed, and `iss` must be the issuer (RFC 9207), so an answer from
 * anywhere else is refused even with the right state.
 */
export function checkCallback(answer: CallbackAnswer, kept: SignInAttempt | null, issuer: string): { code: string } | { error: string } {
  if (!kept?.state) return { error: NO_ATTEMPT };
  if (!answer.state || answer.state !== kept.state) return { error: 'the sign-in answer does not match the request' };
  if (answer.iss !== issuer) return { error: 'the sign-in answer did not come from Outright Mental ID' };
  if (answer.error === 'access_denied') return { error: 'this Outright Mental ID has no access to Shipyard' };
  if (answer.error) return { error: `Outright Mental ID refused the sign-in (${answer.error}${answer.errorDescription ? `: ${answer.errorDescription}` : ''})` };
  if (!answer.code) return { error: 'the sign-in answer carried no code' };
  return { code: answer.code };
}

/** The hash a finished sign-in returns to: a console route, or nothing. Never anything else that was kept. */
export const returnHash = (returnTo: string | null | undefined): string => (typeof returnTo === 'string' && returnTo.startsWith('#/') ? returnTo : '');

/** A JWT's payload, without verifying it (the platform verifies; the console only reads who it is). */
export function decodeClaims(token: string | null | undefined): Record<string, unknown> | null {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The operator a token's claims name: by call sign when they chose one, else by address. */
export function operatorOf(claims: Record<string, unknown> | null): Operator | null {
  const text = (name: string): string | null => (typeof claims?.[name] === 'string' && claims[name] ? claims[name] as string : null);
  const sub = text('sub');
  const email = text('email');
  if (!sub && !email) return null;
  return { sub: sub ?? email!, email, name: text('call_sign') ?? email ?? sub! };
}

/**
 * Whether an ID token answers this sign-in: issued by the issuer, for this
 * client, carrying the nonce this tab sent. It came straight from the token
 * endpoint over TLS, so its signature is not checked again here.
 */
export function idTokenAnswers(idToken: string | null | undefined, expected: { issuer: string; clientId: string; nonce: string }): boolean {
  const claims = decodeClaims(idToken);
  if (!claims) return false;
  const aud = claims['aud'];
  const audiences = Array.isArray(aud) ? aud : [aud];
  return claims['iss'] === expected.issuer && audiences.includes(expected.clientId) && claims['nonce'] === expected.nonce;
}

/** The session a token answer (a redeemed code, or a refresh) becomes. */
export function sessionFromTokens(tokens: Tokens | null, now: number, previous: Session | null = null): Session | null {
  const accessToken = tokens?.access_token ?? null;
  if (!accessToken) return null;
  const claims = decodeClaims(accessToken);
  const exp = typeof claims?.['exp'] === 'number' ? claims['exp'] * 1000 : now + (Number(tokens?.expires_in) || 900) * 1000;
  const idToken = tokens?.id_token ?? previous?.idToken ?? null;
  return {
    accessToken,
    idToken,
    // The refresh token rotates: the new one always replaces the one in hand.
    refreshToken: tokens?.refresh_token ?? previous?.refreshToken ?? null,
    expiresAt: exp,
    operator: operatorOf(claims) ?? operatorOf(decodeClaims(idToken)) ?? previous?.operator ?? null,
  };
}

export const isExpiring = (session: Session | null, now: number): boolean => session !== null && session.expiresAt - REFRESH_AHEAD_MS <= now;
export const isExpired = (session: Session | null, now: number): boolean => session !== null && session.expiresAt <= now;

/**
 * Whether a tab may go to authorize on its own now, given when it last did.
 * Once is a lapsed session being renewed. Twice in a few minutes is the
 * provider signing the browser in and the platform refusing it each time,
 * which would go round for ever, so the second is not made.
 */
export const mayGoAgain = (lastWentAt: number | null, now: number): boolean => lastWentAt === null || now - lastWentAt >= GO_AGAIN_AFTER_MS;

// ── The provider's token endpoint, from the browser ──────────────────────────

interface OAuthError extends Error {
  code?: string;
  /** With NO_ATTEMPT: the route the sign-in that was answered asked for, when this browser kept it. */
  returnTo?: string;
}

async function post(url: string, form: Record<string, string>, fetchImpl: typeof fetch): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
    });
  } catch (error) {
    throw Object.assign(new Error(`Outright Mental ID could not be reached: ${(error as Error).message}`), { code: 'NETWORK' });
  }
  let json: Record<string, unknown> | null = null;
  try { json = await res.json() as Record<string, unknown>; } catch { /* no body */ }
  if (!res.ok) {
    const code = typeof json?.['error'] === 'string' ? json['error'] : `HTTP_${res.status}`;
    throw Object.assign(new Error(String(json?.['error_description'] ?? `Outright Mental ID answered ${res.status}`)), { code });
  }
  return json ?? {};
}

// ── The session ──────────────────────────────────────────────────────────────

export type StartOutcome =
  /** Signed in: a code redeemed, or the browser's session. */
  | { ok: true; operator: Operator | null }
  /** Sent to Outright Mental ID; the page is leaving. */
  | { redirected: true }
  /** The browser signed out, and this tab says so until someone asks to sign in. */
  | { signedOut: true }
  /** The sign-in was refused, or went round, and the browser has no session. */
  | { ok: false; error: string };

export interface Auth {
  readonly operator: Operator | null;
  /** Settle who is signed in. `callback` is the query the provider came back with, when this load is its answer. */
  start(callback?: string | null): Promise<StartOutcome>;
  /** The access token to send, refreshed first when it is about to expire; null when no one is signed in. */
  accessToken(): Promise<string | null>;
  /** A token the platform would not take: a newer one from the refresh token, or null when there is none to be had. */
  renew(refused: string): Promise<string | null>;
  /** The session lapsed and could not be renewed: go to authorize, once, or stop and say why. */
  lapsed(returnTo?: string | null): Promise<StartOutcome>;
  /** The platform took this session's token: whatever went wrong before is over. */
  accepted(): void;
  /** Sign in because someone asked to, returning to `returnTo`. */
  signIn(returnTo?: string | null): Promise<StartOutcome>;
  signOut(): Promise<void>;
  /** Follow the operator as the session changes, here or in another tab; returns the unsubscribe. */
  onChange(listener: (operator: Operator | null) => void): () => void;
}

/** What the session reaches in the browser. The page passes nothing; a test passes all of it. */
export interface AuthEnv {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  tabStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  location: { origin: string; hash: string; assign(url: string): void; reload(): void };
  /** Put a cleaned address in place of the current one. */
  replaceAddress(url: string): void;
  fetch: typeof fetch;
  now(): number;
  /** `fn` while holding the named lock, where the browser has locks. */
  lock<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** Hear another tab change the browser's storage. */
  onStorage(listener: (key: string | null) => void): void;
  /** Hear the browser bring this page back whole from its back/forward cache, where no script ran again. */
  onRestored(listener: () => void): void;
  /** Said when a mounted console finds it cannot stay signed in. */
  onFailure(message: string): void;
}

export function browserEnv(onFailure: (message: string) => void = () => undefined): AuthEnv {
  const storageOf = (name: 'localStorage' | 'sessionStorage'): Storage | null => {
    try { return globalThis[name] ?? null; } catch { return null; }
  };
  return {
    storage: storageOf('localStorage'),
    tabStorage: storageOf('sessionStorage'),
    location,
    replaceAddress: (url) => { try { history.replaceState(null, '', url); } catch { /* no history */ } },
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    lock: (name, fn) => (navigator.locks?.request ? navigator.locks.request(name, () => fn()) as ReturnType<typeof fn> : fn()),
    onStorage: (listener) => { globalThis.addEventListener?.('storage', (event) => listener(event.key)); },
    onRestored: (listener) => {
      globalThis.addEventListener?.('pageshow', (event) => { if ((event as PageTransitionEvent).persisted) listener(); });
    },
    onFailure,
  };
}

export function createAuth(oidc: OidcConfig, env: AuthEnv = browserEnv()): Auth {
  const { storage, tabStorage } = env;
  const urls = endpoints(oidc.issuer);
  const redirectUri = redirectUriOf(oidc, env.location.origin);
  const listeners = new Set<(operator: Operator | null) => void>();
  // What the console kept before Outright Mental ID is of no use now, and is not left lying in the browser.
  try { storage?.removeItem(LEGACY_SESSION_KEY); } catch { /* no storage */ }
  let session = readSession();
  let refreshing: Promise<string | null> | null = null;
  /** The browser had no room for the session: this page keeps its own. */
  let pageOnly = false;
  /** The page is on its way to the provider: nothing sends it there twice. */
  let leaving = false;
  /** Nothing is kept under WENT_KEY, as far as this page knows. */
  let wentClear = false;

  function readSession(): Session | null {
    try {
      const raw = storage?.getItem(SESSION_KEY);
      const stored = raw ? JSON.parse(raw) as Session : null;
      if (!stored?.accessToken) return null;
      // Read from the token each time, so the operator is always who the token says.
      stored.operator = operatorOf(decodeClaims(stored.accessToken)) ?? stored.operator ?? null;
      return stored;
    } catch {
      return null;
    }
  }
  function notify(): void {
    for (const listener of listeners) { try { listener(session?.operator ?? null); } catch { /* a listener's problem */ } }
  }
  function writeSession(next: Session | null): void {
    session = next;
    try {
      if (next) storage?.setItem(SESSION_KEY, JSON.stringify(next));
      else storage?.removeItem(SESSION_KEY);
      pageOnly = false;
    } catch {
      pageOnly = next !== null;
    }
    notify();
  }
  const tabGet = (key: string): string | null => { try { return tabStorage?.getItem(key) ?? null; } catch { return null; } };
  const tabSet = (key: string, value: string): void => { try { tabStorage?.setItem(key, value); } catch { /* no storage */ } };
  const tabDrop = (key: string): void => { try { tabStorage?.removeItem(key); } catch { /* no storage */ } };
  /** Whether this tab can keep a sign-in attempt, and with it the record that stops a sign-in going round. */
  const tabKeeps = (): boolean => {
    tabSet(PROBE_KEY, '1');
    const kept = tabGet(PROBE_KEY) === '1';
    tabDrop(PROBE_KEY);
    return kept;
  };
  /** The routes kept browser-wide, without the stale ones and without anything that is not a route. */
  const readRoutes = (): Record<string, { returnTo: string; at: number }> => {
    const routes: Record<string, { returnTo: string; at: number }> = {};
    try {
      const stored = JSON.parse(storage?.getItem(ROUTES_KEY) ?? 'null') as Record<string, { returnTo?: unknown; at?: unknown }> | null;
      for (const [state, route] of Object.entries(stored ?? {})) {
        const at = Number(route?.at);
        const age = env.now() - at;
        const returnTo = returnHash(route?.returnTo as string);
        if (returnTo && age >= 0 && age < ROUTE_KEPT_MS) routes[state] = { returnTo, at };
      }
    } catch { /* nothing kept, or nothing readable */ }
    return routes;
  };
  const writeRoutes = (routes: Record<string, { returnTo: string; at: number }>): void => {
    try {
      if (Object.keys(routes).length) storage?.setItem(ROUTES_KEY, JSON.stringify(routes));
      else storage?.removeItem(ROUTES_KEY);
    } catch { /* no storage: the sign-in still works, and lands on the front page */ }
  };
  /** Keep the route a sign-in returns to where every tab of this browser can find it. An attempt for the front page keeps nothing. */
  const keepRoute = (attempt: SignInAttempt): void => {
    if (!attempt.returnTo) return;
    // Read without the stale ones, so each route kept sweeps out those no answer ever came for.
    writeRoutes({ ...readRoutes(), [attempt.state]: { returnTo: attempt.returnTo, at: attempt.at } });
  };
  /** The route kept for a state, used once: it is gone from the browser as it is read. */
  const takeRoute = (state: string | null | undefined): string => {
    if (!state) return '';
    const routes = readRoutes();
    const route = Object.hasOwn(routes, state) ? routes[state]!.returnTo : '';
    if (route) {
      delete routes[state];
      writeRoutes(routes);
    }
    return route;
  };
  /**
   * Whether this tab may go to authorize without being asked. Not twice in a
   * few minutes (`mayGoAgain`), unless the last trip never came back: its
   * attempt is still kept, where a callback of any kind would have spent it.
   * That trip was given up at the provider's sign-in page (Back, the address
   * typed again), so nothing was signed in and nothing was refused.
   */
  const mayGoUnasked = (): boolean => mayGoAgain(Number(tabGet(WENT_KEY)) || null, env.now()) || tabGet(SIGN_IN_KEY) !== null;

  /**
   * Follow the browser's session as another tab left it; true when it had
   * moved on. Signed out there, this tab stops too: it goes to its own front
   * page and says it is signed out. It does not go to the provider, where the
   * session the other tab is ending might still sign it straight back in.
   */
  function follow(): boolean {
    if (!storage || pageOnly) return false;
    const was = session;
    const next = readSession();
    if ((next?.accessToken ?? null) === (was?.accessToken ?? null)) return false;
    session = next;
    notify();
    if (was && !next && !leaving) {
      leaving = true;
      tabSet(SIGNED_OUT_KEY, '1');
      env.location.assign('/');
    }
    return true;
  }
  env.onStorage((key) => {
    if (key === SESSION_KEY || key === null) follow();
  });
  // A page brought back whole is as this tab left it: on its way to the provider with nothing to press, or
  // mounted over a session since ended. Loading it again settles who is signed in.
  env.onRestored(() => { env.location.reload(); });

  async function refreshNow(tried: Session): Promise<void> {
    // Another tab signed in or out while the provider answered: that is newer than this refresh.
    const movedOn = (): boolean => follow() || session?.accessToken !== tried.accessToken;
    try {
      const answer = await post(urls.token, { grant_type: 'refresh_token', refresh_token: tried.refreshToken!, client_id: oidc.clientId }, env.fetch);
      const fresh = sessionFromTokens(answer as Tokens, env.now(), tried);
      if (!fresh) throw Object.assign(new Error('Outright Mental ID answered no tokens'), { code: 'NO_TOKENS' });
      if (!movedOn()) writeSession(fresh);
    } catch (error) {
      if (!movedOn()) {
        // A refresh the provider refuses ends the session; the provider out of reach ends nothing.
        if ((error as OAuthError).code !== 'invalid_grant') throw error;
        writeSession(null);
        // Whoever was waiting on the token gets none; the page goes to sign in again, once.
        void auth.lapsed();
      }
    }
  }

  /** Under the lock: refresh if the session still needs it once the lock is held. */
  async function refresh(): Promise<string | null> {
    follow();
    const tried = session;
    if (!tried?.refreshToken || !isExpiring(tried, env.now())) return tried?.accessToken ?? null;
    await refreshNow(tried);
    return session?.accessToken ?? null;
  }

  async function begin(returnTo: string | null, asked: boolean): Promise<StartOutcome> {
    if (leaving) return { redirected: true };
    if (!asked) {
      if (!mayGoUnasked()) {
        return { ok: false, error: 'Outright Mental ID signed this browser in, and Shipyard still would not take the sign-in. Sign in again, or contact Outright Mental support if it keeps happening.' };
      }
      tabSet(WENT_KEY, String(env.now()));
      wentClear = false;
    }
    leaving = true;
    const attempt: SignInAttempt = { state: randomToken(), nonce: randomToken(), verifier: randomToken(), returnTo: returnHash(returnTo ?? env.location.hash), at: env.now() };
    tabSet(SIGN_IN_KEY, JSON.stringify(attempt));
    keepRoute(attempt);
    tabDrop(SIGNED_OUT_KEY);
    env.location.assign(authorizeUrl(oidc, redirectUri, attempt, await pkceChallenge(attempt.verifier)));
    return { redirected: true };
  }

  async function finishCallback(search: string): Promise<void> {
    let kept: SignInAttempt | null = null;
    try { kept = JSON.parse(tabGet(SIGN_IN_KEY) ?? 'null') as SignInAttempt | null; } catch { /* nothing kept */ }
    tabDrop(SIGN_IN_KEY);
    const callback = readCallback(search);
    // The route kept for this answer's state is spent here, whichever tab the answer came back in.
    const route = takeRoute(callback.state);
    // This tab's own attempt was answered or given up either way: its route is not left behind.
    if (kept?.state && kept.state !== callback.state) takeRoute(kept.state);
    // An answer to a sign-in another tab started returns to the route that tab asked for.
    const returnTo = kept?.state ? returnHash(kept.returnTo) : route;
    // The code leaves the address before anything else: the page's history keeps only the cleaned one.
    env.replaceAddress(`/${returnTo}`);
    if (!kept?.state) throw Object.assign(new Error(NO_ATTEMPT), { code: 'NO_ATTEMPT', returnTo });
    const checked = checkCallback(callback, kept, oidc.issuer);
    if ('error' in checked) throw new Error(checked.error);
    const answer = await post(urls.token, {
      grant_type: 'authorization_code', code: checked.code, redirect_uri: redirectUri, client_id: oidc.clientId, code_verifier: kept!.verifier,
    }, env.fetch) as Tokens;
    if (!idTokenAnswers(answer.id_token, { issuer: oidc.issuer, clientId: oidc.clientId, nonce: kept!.nonce })) {
      throw new Error('the tokens Outright Mental ID answered are not for this sign-in');
    }
    const next = sessionFromTokens(answer, env.now());
    if (!next) throw new Error('Outright Mental ID answered no access token');
    writeSession(next);
  }

  const auth: Auth = {
    get operator() { return session?.operator ?? null; },

    async start(callback = null) {
      /** The route a sign-in started in another tab asked for, when this load is its answer. */
      let wanted: string | null = null;
      if (callback !== null) {
        try {
          await finishCallback(callback);
          return { ok: true, operator: session?.operator ?? null };
        } catch (error) {
          // A refused answer signs no one in; a browser already signed in (another tab) stays so.
          // An answer to a sign-in another tab started (the emailed link opens a tab of its own) is not refused
          // and not redeemed: this tab asks for itself below. It does so only where it can keep the attempt and
          // the record of having gone, so an answer that no tab here can match never sends the browser round.
          const elsewhere = (error as OAuthError).code === 'NO_ATTEMPT' && tabKeeps() && mayGoUnasked();
          if (!session && !elsewhere) return { ok: false, error: (error as Error).message };
          wanted = (error as OAuthError).returnTo || null;
        }
      }
      if (session && (!isExpired(session, env.now()) || session.refreshToken)) {
        try { await auth.accessToken(); } catch { /* the provider out of reach: a token not yet expired still serves */ }
        if (session && !isExpired(session, env.now())) {
          tabDrop(SIGNED_OUT_KEY);
          return { ok: true, operator: session.operator };
        }
      }
      if (leaving) return { redirected: true };
      if (!session && tabGet(SIGNED_OUT_KEY)) return { signedOut: true };
      return begin(wanted, false);
    },

    async accessToken() {
      follow();
      if (!session) return null;
      if (!isExpiring(session, env.now())) return session.accessToken;
      if (!session.refreshToken) return isExpired(session, env.now()) ? null : session.accessToken;
      refreshing ??= env.lock(REFRESH_LOCK, refresh).finally(() => { refreshing = null; });
      return refreshing;
    },

    async renew(refused) {
      return env.lock(REFRESH_LOCK, async () => {
        follow();
        const tried = session;
        if (!tried) return null;
        // Another tab, or a refresh already under way, has a newer token than the one refused.
        if (tried.accessToken !== refused) return tried.accessToken;
        if (!tried.refreshToken) return null;
        await refreshNow(tried);
        return session && session.accessToken !== refused ? session.accessToken : null;
      });
    },

    async lapsed(returnTo = null) {
      const outcome = await begin(returnTo, false);
      if ('ok' in outcome && !outcome.ok) env.onFailure(outcome.error);
      return outcome;
    },

    accepted() {
      if (!wentClear) tabDrop(WENT_KEY);
      wentClear = true;
    },

    async signIn(returnTo = null) {
      return begin(returnTo, true);
    },

    async signOut() {
      const ending = session;
      leaving = true;
      tabSet(SIGNED_OUT_KEY, '1');
      tabDrop(WENT_KEY);
      writeSession(null);
      if (ending?.refreshToken) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          post(urls.revoke, { token: ending.refreshToken, client_id: oidc.clientId }, env.fetch).catch(() => undefined),
          new Promise((resolve) => { timer = setTimeout(resolve, REVOKE_WAIT_MS); }),
        ]);
        clearTimeout(timer);
      }
      env.location.assign(endSessionUrl(oidc, redirectUri, ending?.idToken ?? null));
    },

    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return auth;
}
