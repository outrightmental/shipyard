import {
  clockTimeRefs,
  formatLocalTime,
  formatWaitRemaining,
  readClaudeCredentials,
  type ClaudeAuthResult,
  type ClockTimeRef,
} from "./claude-agent.js";
import { createHash } from "node:crypto";
import type { EventEmitter } from "./event-emitter.js";

// ─── Live Claude account usage (#254) ────────────────────────────────────────
//
// A `"claude-usage-limit"` work hold says the subscription quota ran out after
// the fact. This is the other side of it: how much of the account's usage
// window is already used and when it resets, read once a minute for the gauge
// in the Dashboard header, so work can be planned against what is left.

/** Anthropic's report of a Claude account's rolling usage windows. */
export const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

/**
 * Who a Claude login token belongs to: the account's profile, read once per
 * token so each reading can say which account it is of (`loginDigest`).
 */
export const ANTHROPIC_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

/** OAuth-authenticated requests to the endpoint must opt in to this beta. */
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";

/** How often the gauge is refreshed. The endpoint rate-limits per token. */
export const USAGE_POLL_INTERVAL_MS = 60_000;

/**
 * The usage windows a Claude account can report, by their key in the
 * response: the rolling 5-hour window and the weekly one.
 */
export type UsageWindow = "five_hour" | "seven_day";

const USAGE_WINDOWS: readonly UsageWindow[] = ["five_hour", "seven_day"];

/** How log lines and reasons name each window, e.g. "41% of the weekly window used". */
export const USAGE_WINDOW_NAMES: Readonly<Record<UsageWindow, string>> = {
  five_hour: "5-hour",
  seven_day: "weekly",
};

/** The length of each usage window. No reading older than this can describe
 *  the window that is open now. */
const USAGE_WINDOW_MS: Readonly<Record<UsageWindow, number>> = {
  five_hour: 5 * 60 * 60_000,
  seven_day: 7 * 24 * 60 * 60_000,
};

/** A request still hanging after this is given up on until the next poll. */
const USAGE_REQUEST_TIMEOUT_MS = 15_000;

/** How messages name env.yaml's token. */
export const CONFIGURED_TOKEN_LABEL = "anthropic_usage_token";
/** How messages name the token the Claude CLI itself is logged in with. */
export const CLAUDE_LOGIN_LABEL = "the Claude CLI login";

/**
 * - `ok`: live numbers.
 * - `unconfigured`: nothing to read with — no `anthropic_usage_token` in
 *   env.yaml, and the Claude CLI is not logged in to a Claude account.
 * - `unavailable`: there is a token, but this reading could not be taken.
 */
export type UsageStatus = "ok" | "unconfigured" | "unavailable";

/** One window of a reading: how much of it is used, and when it resets. */
export interface UsageWindowReading {
  /** Percent (0–100) of the window consumed. */
  usedPercent: number;
  /** Epoch millis the window resets; null while none is open. */
  resetsAtMs: number | null;
}

/** One reading, exactly as it is sent to the Dashboard. Never holds the token. */
export interface UsageReading {
  status: UsageStatus;
  /** Which window the numbers are of; null whenever `usedPercent` is. */
  window: UsageWindow | null;
  /** Percent (0–100) of that window consumed; null unless status is "ok",
   *  or an "unavailable" reading holds over the last good one's (see `heldFromMs`). */
  usedPercent: number | null;
  /** Epoch millis that window resets; null when unknown or none is open. */
  resetsAtMs: number | null;
  /** Epoch millis this reading was taken. */
  fetchedAtMs: number;
  /**
   * Every window the response carried, by its key in the response: the two the
   * gauge knows and any other the account reports (see `parseUsageWindows`).
   * Only on an "ok" reading. `window`, `usedPercent` and `resetsAtMs` above
   * are still the most used of the gauge's two; this is the whole of what was
   * read, for whoever counts the account's quota over time. A held reading
   * carries none: its numbers are the last good reading's, not a response's.
   */
  windows?: Record<string, UsageWindowReading>;
  /**
   * Which Claude account the reading is of: the digest of the login's address
   * (`loginDigest`), never the address. Only on an "ok" reading, and only once
   * the profile endpoint has said whose the token is. Signal matches it against
   * the address the operator recorded for each subscription, so a machine is
   * counted for the account it is signed in to, whichever that is today.
   */
  login?: string;
  /** Why this reading has no fresh numbers, for the gauge's tooltip; empty when status is "ok". */
  reason: string;
  /**
   * Set only on an "unavailable" reading that carries the numbers of the last
   * good one, so a failed read — a 529 from an overloaded endpoint, say — does
   * not blank the gauge: the epoch millis those numbers were read.
   */
  heldFromMs?: number;
  /**
   * The wall-clock times `reason` names, as the server rendered them, so the
   * Dashboard can show them in the viewer's time zone instead. Absent when the
   * reason names none.
   */
  clockTimes?: ClockTimeRef[];
}

/**
 * One window of a usage response, e.g. `{ "utilization": 37.0, "resets_at":
 * "2026-…+00:00" }`. `utilization` is already a percentage. `resets_at` is null
 * while no window is open. Null when the window is absent or malformed. With
 * `resetOptional`, a window that names no `resets_at` at all is read as one
 * whose reset is not known; one that names it badly is still malformed.
 */
function parseUsageWindow(value: unknown, resetOptional = false): UsageWindowReading | null {
  if (typeof value !== "object" || value === null) return null;
  const utilization = (value as Record<string, unknown>)["utilization"];
  if (typeof utilization !== "number" || !Number.isFinite(utilization)) return null;
  const resetsAt = (value as Record<string, unknown>)["resets_at"];
  const resetsAtMs =
    resetsAt === null || (resetOptional && resetsAt === undefined)
      ? null
      : typeof resetsAt === "string" ? Date.parse(resetsAt) : Number.NaN;
  if (resetsAtMs !== null && !Number.isFinite(resetsAtMs)) return null;
  return {
    usedPercent: Math.min(100, Math.max(0, utilization)),
    resetsAtMs,
  };
}

/**
 * The window the gauge shows, out of a usage response:
 * `{ "five_hour": { … }, "seven_day": { … }, … }`. A window the account does
 * not have is null — since Oct 31, 2026 the endpoint has answered
 * `"five_hour": null` for a Max account that still has a weekly window, which
 * left the gauge with no reading at all for as long as only the 5-hour window
 * was read. Of the windows reported, the most used one is shown, because it is
 * the one that will stop work first; on a tie, the 5-hour one. Returns null
 * when the response has no usable window.
 */
export function parseUsageResponse(
  body: unknown,
): { window: UsageWindow; usedPercent: number; resetsAtMs: number | null } | null {
  if (typeof body !== "object" || body === null) return null;
  let shown: { window: UsageWindow; usedPercent: number; resetsAtMs: number | null } | null = null;
  for (const window of USAGE_WINDOWS) {
    const parsed = parseUsageWindow((body as Record<string, unknown>)[window]);
    if (parsed !== null && (shown === null || parsed.usedPercent > shown.usedPercent)) {
      shown = { window, ...parsed };
    }
  }
  return shown;
}

/** A window's key as it is kept: Anthropic's own, when it is a plain lower-case name. */
const USAGE_WINDOW_KEY = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** No account reports this many windows; a response that seems to is not read past it. */
export const MAX_USAGE_WINDOWS = 16;

/**
 * Every window a usage response carries: each top-level key whose value has a
 * numeric `utilization`, by that key. The gauge shows one window
 * (`parseUsageResponse`); this keeps them all, the 5-hour and the weekly one
 * and whatever else an account reports under a name of its own (a weekly
 * window for one model, say), with nothing assumed about which names exist. A
 * window answered null, a value that is no window, and a key that is not a
 * plain name are left out. A window that names no reset is kept, its reset
 * unknown: the gauge needs one to show, a count of what is used does not. The
 * gauge's two come first, then the rest by name.
 */
export function parseUsageWindows(body: unknown): Record<string, UsageWindowReading> {
  const windows: Record<string, UsageWindowReading> = {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) return windows;
  const known: readonly string[] = USAGE_WINDOWS;
  const keys = [
    ...known.filter((key) => Object.hasOwn(body, key)),
    ...Object.keys(body).filter((key) => !known.includes(key)).sort(),
  ];
  for (const key of keys) {
    if (Object.keys(windows).length >= MAX_USAGE_WINDOWS) break;
    if (!USAGE_WINDOW_KEY.test(key)) continue;
    const parsed = parseUsageWindow((body as Record<string, unknown>)[key], true);
    if (parsed !== null) windows[key] = parsed;
  }
  return windows;
}

/**
 * What a failed status means for the operator. Composed here rather than
 * passed through from the response, so nothing the server echoes back — the
 * credential included — can reach the browser.
 */
function describeHttpFailure(status: number, tokenLabel: string): string {
  if (status === 401) {
    return `Anthropic rejected ${tokenLabel} (HTTP 401) — it may have expired`;
  }
  if (status === 403) {
    return `${tokenLabel} may not read usage (HTTP 403) — it needs the user:profile scope of a Claude login token`;
  }
  if (status === 429) return "Anthropic is rate-limiting usage reads (HTTP 429)";
  if (status === 529) return "Anthropic is overloaded (HTTP 529)";
  return `Anthropic usage endpoint answered HTTP ${status}`;
}

export interface FetchUsageOptions {
  fetchImpl?: typeof fetch;
  clock?: () => number;
  timeoutMs?: number;
  /** How failure reasons name the token (default: anthropic_usage_token). */
  tokenLabel?: string;
}

function readingWithoutNumbers(
  status: Exclude<UsageStatus, "ok">,
  reason: string,
  nowMs: number,
  clockTimes: ClockTimeRef[] = [],
): UsageReading {
  return {
    status,
    window: null,
    usedPercent: null,
    resetsAtMs: null,
    fetchedAtMs: nowMs,
    reason,
    ...(clockTimes.length > 0 ? { clockTimes } : {}),
  };
}

/** Read the account's usage once. Never throws: a failure is a reading too. */
export async function fetchAnthropicUsage(
  token: string,
  options: FetchUsageOptions = {},
): Promise<UsageReading> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const clock = options.clock ?? Date.now;
  const timeoutMs = options.timeoutMs ?? USAGE_REQUEST_TIMEOUT_MS;
  const tokenLabel = options.tokenLabel ?? CONFIGURED_TOKEN_LABEL;
  const unavailable = (reason: string): UsageReading =>
    readingWithoutNumbers("unavailable", reason, clock());

  let body: unknown;
  try {
    const response = await fetchImpl(ANTHROPIC_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + token,
        "anthropic-beta": ANTHROPIC_OAUTH_BETA,
        Accept: "application/json",
        "User-Agent": "shipyard",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return unavailable(describeHttpFailure(response.status, tokenLabel));
    }
    try {
      body = await response.json();
    } catch {
      return unavailable("Anthropic usage endpoint returned unreadable JSON");
    }
  } catch (error) {
    return unavailable(
      error instanceof Error && error.name === "TimeoutError"
        ? `Anthropic usage endpoint did not answer within ${Math.round(timeoutMs / 1000)}s`
        : "could not reach the Anthropic usage endpoint",
    );
  }

  const parsed = parseUsageResponse(body);
  if (parsed === null) return unavailable("the account reports no 5-hour or weekly usage window");
  return { status: "ok", ...parsed, fetchedAtMs: clock(), windows: parseUsageWindows(body), reason: "" };
}

/** What a login's address is prefixed with before it is digested: Signal digests the address it holds the same way. */
const LOGIN_DIGEST_PREFIX = "claude-login:";

/**
 * The digest a reading names its account by: SHA-256, in hex, of the login's
 * address, trimmed and in lower case, after `claude-login:`. Signal works out
 * the same digest from the address it holds for each subscription and compares
 * the two; the address itself is never on a reading, and never told to Signal.
 */
export function loginDigest(email: string): string {
  return createHash("sha256").update(LOGIN_DIGEST_PREFIX + email.trim().toLowerCase()).digest("hex");
}

/**
 * Whose a token is, by the profile endpoint: `login`, the digest of its
 * account's address (`loginDigest`), and `email`, the address itself, trimmed.
 * The address is only ever for the member to say to Shipyard which account it
 * is logged in to, so the Fleet page can name it (#81): it is never put on a
 * reading, and so never reaches Signal. `settled` is false when the endpoint
 * could not be asked or did not answer 200, so the question is put again
 * later; an answer with no address in it settles it as null. Never throws, and
 * nothing else the endpoint says is kept.
 */
export async function fetchLoginAccount(
  token: string,
  options: Pick<FetchUsageOptions, "fetchImpl" | "timeoutMs"> = {},
): Promise<LoginAnswer & { email: string | null }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(ANTHROPIC_PROFILE_URL, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + token,
        "anthropic-beta": ANTHROPIC_OAUTH_BETA,
        Accept: "application/json",
        "User-Agent": "shipyard",
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? USAGE_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { settled: false, login: null, email: null };
    }
    const body: unknown = await response.json();
    const account = typeof body === "object" && body !== null ? (body as Record<string, unknown>)["account"] : undefined;
    const email = typeof account === "object" && account !== null ? (account as Record<string, unknown>)["email"] : undefined;
    return typeof email === "string" && email.includes("@")
      ? { settled: true, login: loginDigest(email), email: email.trim() }
      : { settled: true, login: null, email: null };
  } catch {
    return { settled: false, login: null, email: null };
  }
}

/** Whose a token is, as `fetchLoginAccount` says, with only the digest of the address kept. */
export async function fetchLoginDigest(
  token: string,
  options: Pick<FetchUsageOptions, "fetchImpl" | "timeoutMs"> = {},
): Promise<{ settled: boolean; login: string | null }> {
  const { settled, login } = await fetchLoginAccount(token, options);
  return { settled, login };
}

/**
 * The profile endpoint's answer about a token: whether it answered at all,
 * the digest of the account's address, and — where it is wanted — the
 * address itself.
 */
export interface LoginAnswer {
  settled: boolean;
  login: string | null;
  email?: string | null;
}

/** A profile that could not be read is asked for again after this long, not on every poll. */
const LOGIN_RETRY_MS = 10 * 60_000;

/** Reads the Claude CLI's stored credentials blob; see `readClaudeCredentials`. */
export type ClaudeCredentialsReader = () => Promise<{ raw: string } | ClaudeAuthResult>;

const NO_CLAUDE_LOGIN_REASON =
  "no Claude login to read it with — log in with `claude`, or set anthropic_usage_token in env.yaml";

/**
 * The access token the Claude CLI is logged in with: the `claudeAiOauth`
 * credential it keeps for its own runs, which carries the `user:profile` scope
 * the usage endpoint needs. Read afresh for every poll, because the CLI renews
 * it and a copy taken at startup would expire within hours. Shipyard never renews
 * it itself — that would hand the CLI a used-up refresh token.
 *
 * Without one — the CLI is not logged in, or runs on a Console API key, which
 * has no usage windows — returns why instead, as the status the gauge shows.
 */
export async function readClaudeLoginToken(
  nowMs: number,
  readCredentials: ClaudeCredentialsReader = readClaudeCredentials,
): Promise<
  { token: string } | { status: Exclude<UsageStatus, "ok">; reason: string; clockTimes?: ClockTimeRef[] }
> {
  const read = await readCredentials();
  if ("valid" in read) {
    return read.reason === "credentials not found"
      ? { status: "unconfigured", reason: NO_CLAUDE_LOGIN_REASON }
      : { status: "unavailable", reason: `could not read the Claude CLI login: ${read.reason ?? "unknown error"}` };
  }
  let credentials: unknown;
  try {
    credentials = JSON.parse(read.raw);
  } catch {
    // Never quote the blob: it is the credential.
    return { status: "unavailable", reason: "the Claude CLI's credentials are not valid JSON" };
  }
  const oauth = typeof credentials === "object" && credentials !== null
    ? (credentials as Record<string, unknown>)["claudeAiOauth"]
    : undefined;
  const fields = typeof oauth === "object" && oauth !== null ? (oauth as Record<string, unknown>) : {};
  const token = typeof fields["accessToken"] === "string" ? fields["accessToken"].trim() : "";
  if (token === "") return { status: "unconfigured", reason: NO_CLAUDE_LOGIN_REASON };
  const expiresAt = fields["expiresAt"];
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt <= nowMs) {
    // Asking anyway would only earn a 401.
    return {
      status: "unavailable",
      reason: `the Claude CLI login expired at ${formatLocalTime(expiresAt)} — claude renews it the next time it runs`,
      clockTimes: clockTimeRefs(expiresAt),
    };
  }
  return { token };
}

/**
 * One reading as a log line, e.g. "Claude usage: 41% of the 5-hour window
 * used · resets in 37m (Oct 14, 10:10 PM)".
 */
export function formatUsageLine(reading: UsageReading): string {
  if (reading.status === "unconfigured") return `Claude usage: off — ${reading.reason}`;
  if (reading.status !== "ok" || reading.usedPercent === null || reading.window === null) {
    const held = reading.heldFromMs !== undefined && reading.usedPercent !== null && reading.window !== null
      ? ` · still showing ${Math.round(reading.usedPercent)}% of the ${USAGE_WINDOW_NAMES[reading.window]} window` +
        ` from ${formatLocalTime(reading.heldFromMs)}`
      : "";
    return `Claude usage: unavailable — ${reading.reason}${held}`;
  }
  const used = `${Math.round(reading.usedPercent)}% of the ${USAGE_WINDOW_NAMES[reading.window]} window used`;
  if (reading.resetsAtMs === null) return `Claude usage: ${used} · no window open yet`;
  return (
    `Claude usage: ${used} · resets in ${formatWaitRemaining(reading.resetsAtMs - reading.fetchedAtMs)}` +
    ` (${formatLocalTime(reading.resetsAtMs)})`
  );
}

function usageDecile(reading: UsageReading): number | null {
  return reading.usedPercent === null ? null : Math.floor(reading.usedPercent / 10);
}

/** Two readings of one window can disagree on its reset by a fraction of a second. */
function sameReset(a: number | null, b: number | null): boolean {
  return a === null || b === null ? a === b : Math.abs(a - b) < 60_000;
}

/**
 * The line to log for `reading`, or null when it says nothing new since
 * `previous`. A reading arrives every minute, so the log hears about the first
 * one, about every change of status, reason or window shown, and — while
 * readings are live — about each further 10% of the window used and each new
 * window; not about every poll.
 */
export function describeUsageChange(
  previous: UsageReading | null,
  reading: UsageReading,
): string | null {
  const unchanged =
    previous !== null &&
    previous.status === reading.status &&
    previous.reason === reading.reason &&
    previous.window === reading.window &&
    usageDecile(previous) === usageDecile(reading) &&
    sameReset(previous.resetsAtMs, reading.resetsAtMs);
  return unchanged ? null : formatUsageLine(reading);
}

export interface UsageMonitorOptions {
  /** env.yaml's `anthropic_usage_token`. Blank or missing: the Claude CLI's own login is used. */
  token: string | null | undefined;
  emitter: EventEmitter;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  clock?: () => number;
  /** Where the Claude CLI's login is read from when no token is configured. */
  readCredentials?: ClaudeCredentialsReader;
  /** Told, in one line, whenever a reading changes what the gauge says. */
  log?: (line: string) => void;
  /** Whose a token is; by default, the profile endpoint (`fetchLoginAccount`). */
  readLogin?: (token: string) => Promise<LoginAnswer>;
  /**
   * Told the address of the Claude account usage is read for, whenever it is
   * learned or changes, and null once there is no login to read with, or the
   * login's profile names no address. A fleet member says it to Shipyard, for
   * its card on the Fleet page (#81). Never told while it is not yet known.
   */
  onAccount?: (email: string | null) => void;
}

/**
 * Keeps the header gauge live: reads usage as soon as it starts, then once per
 * interval, publishing every reading as a `usage-update` event — a failed one
 * carrying the last good numbers along. The next read is scheduled only after
 * the previous one settles, so a slow endpoint can never stack requests up.
 */
export class AnthropicUsageMonitor {
  private readonly token: string;
  private readonly emitter: EventEmitter;
  private readonly intervalMs: number;
  private readonly clock: () => number;
  private readonly fetchOptions: FetchUsageOptions;
  private readonly readCredentials: ClaudeCredentialsReader;
  private readonly log: ((line: string) => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private last: UsageReading | null = null;
  private lastOk: UsageReading | null = null;
  private readonly readLogin: (token: string) => Promise<LoginAnswer>;
  private readonly onAccount: ((email: string | null) => void) | undefined;
  /** Whose the last token read with was: kept by a digest of the token, never the token. */
  private known: { token: string; login: string | null; email: string | null; settled: boolean; askedAtMs: number } | null = null;
  /** The account last told to `onAccount`; undefined before the first. */
  private toldAccount: string | null | undefined = undefined;

  constructor(options: UsageMonitorOptions) {
    this.token = options.token?.trim() ?? "";
    this.emitter = options.emitter;
    this.intervalMs = options.intervalMs ?? USAGE_POLL_INTERVAL_MS;
    this.clock = options.clock ?? Date.now;
    this.fetchOptions = {
      clock: this.clock,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    };
    this.readCredentials = options.readCredentials ?? readClaudeCredentials;
    this.log = options.log;
    this.readLogin = options.readLogin ?? ((token) => fetchLoginAccount(token, this.fetchOptions));
    this.onAccount = options.onAccount;
  }

  /** True when env.yaml sets a token; otherwise the Claude CLI's login is used. */
  get configured(): boolean {
    return this.token.length > 0;
  }

  /** What usage is read with, for the startup banner. */
  get tokenLabel(): string {
    return this.configured ? CONFIGURED_TOKEN_LABEL : CLAUDE_LOGIN_LABEL;
  }

  /**
   * Publish a reading now and every interval after. Polling continues even
   * while there is nothing to read with, so a `claude` login made after
   * startup lights the gauge without a restart.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.pollAndReschedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Take one reading and publish it. */
  async poll(): Promise<UsageReading> {
    const reading = this.holdLastOk(await this.read());
    this.publish(reading);
    return reading;
  }

  /**
   * A failed read keeps the last good numbers on the gauge. The endpoint
   * answers the odd poll with a 529 or not at all, and blanking the gauge for
   * that minute made it flicker in and out (#261). The numbers are let go once
   * the window they describe has reset — or, when no window was open, once a
   * whole window's length has passed — or when there is no login left to read
   * with; the reason still says why this reading failed.
   */
  private holdLastOk(reading: UsageReading): UsageReading {
    if (reading.status === "ok") {
      this.lastOk = reading;
      return reading;
    }
    if (reading.status === "unconfigured") {
      this.lastOk = null;
      return reading;
    }
    const last = this.lastOk;
    if (last === null || last.window === null) return reading;
    if ((last.resetsAtMs ?? last.fetchedAtMs + USAGE_WINDOW_MS[last.window]) <= reading.fetchedAtMs) {
      return reading;
    }
    return {
      ...reading,
      window: last.window,
      usedPercent: last.usedPercent,
      resetsAtMs: last.resetsAtMs,
      heldFromMs: last.fetchedAtMs,
    };
  }

  private async read(): Promise<UsageReading> {
    let token: string;
    let tokenLabel: string;
    if (this.configured) {
      token = this.token;
      tokenLabel = CONFIGURED_TOKEN_LABEL;
    } else {
      let login: Awaited<ReturnType<typeof readClaudeLoginToken>>;
      try {
        login = await readClaudeLoginToken(this.clock(), this.readCredentials);
      } catch {
        login = { status: "unavailable", reason: "could not read the Claude CLI login" };
      }
      if (!("token" in login)) {
        // No login at all is an account known to be none; one that could not be read says nothing of whose it is.
        if (login.status === "unconfigured") this.tellAccount(null);
        return readingWithoutNumbers(login.status, login.reason, this.clock(), login.clockTimes);
      }
      token = login.token;
      tokenLabel = CLAUDE_LOGIN_LABEL;
    }
    const reading = await fetchAnthropicUsage(token, { ...this.fetchOptions, tokenLabel });
    if (reading.status !== "ok") return reading;
    const known = await this.loginOf(token);
    if (known.settled || known.email !== null) this.tellAccount(known.email);
    // The address stays off the reading: only its digest is told to Signal.
    return known.login === null ? reading : { ...reading, login: known.login };
  }

  /** Say whose account usage is read for, when that is news. */
  private tellAccount(email: string | null): void {
    if (this.onAccount === undefined || this.toldAccount === email) return;
    this.toldAccount = email;
    try {
      this.onAccount(email);
    } catch {
      // Whoever is told must not stop the gauge's polling.
    }
  }

  /**
   * Whose a token is: asked of the profile endpoint once for each token, so once
   * each time the CLI renews its login, or a few hours apart. A switch of login
   * brings a new token, and with it the new account. A question that could not
   * be answered is put again after `LOGIN_RETRY_MS`, never on every poll.
   */
  private async loginOf(token: string): Promise<{ login: string | null; email: string | null; settled: boolean }> {
    const key = createHash("sha256").update(token).digest("hex");
    const nowMs = this.clock();
    const known = this.known?.token === key ? this.known : null;
    if (known !== null && (known.settled || nowMs - known.askedAtMs < LOGIN_RETRY_MS)) return known;
    let answer: LoginAnswer;
    try {
      answer = await this.readLogin(token);
    } catch {
      answer = { settled: false, login: null };
    }
    // A failed question keeps what this token was last known to be.
    const login = answer.settled ? answer.login : known?.login ?? null;
    const email = answer.settled ? answer.email ?? null : known?.email ?? null;
    this.known = { token: key, login, email, settled: answer.settled, askedAtMs: nowMs };
    return this.known;
  }

  private async pollAndReschedule(): Promise<void> {
    await this.poll();
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollAndReschedule();
    }, this.intervalMs);
    // Polling must never be the thing that keeps the process alive.
    this.timer.unref?.();
  }

  private publish(reading: UsageReading): void {
    const line = describeUsageChange(this.last, reading);
    this.last = reading;
    if (line !== null) {
      try {
        this.log?.(line);
      } catch {
        // A log that cannot be written must not stop the gauge's polling.
      }
    }
    this.emitter.emit("usage-update", { ...reading });
  }
}
