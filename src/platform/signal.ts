import type { WireEvent } from "../shared/replay-cache.js";
import { iso, type Platform } from "./platform.js";
import { signedHeaders } from "./sigv4.js";

/**
 * Telling Signal: each fleet member's reading of its Claude account's quota,
 * passed on to the studio's own Signal, so one place holds what every account
 * stands at.
 *
 * A member reads its account's usage once a minute and posts the reading here
 * with its other events (src/anthropic-usage.ts, src/fleet/uplink.ts). This is
 * the one place every member's reading passes, already authenticated, so the
 * telling is done here, once, as the role the function runs as: nothing holds
 * a token, here or on any machine.
 *
 * AS ITS ROLE. Signal's API takes the reading at a route only a role it has
 * let in may call (`POST /role/tell/shipyard`, authorized by IAM), in the
 * same AWS account. The request is signed with Signature Version 4 (sigv4.ts)
 * for the service `execute-api`, with the short-lived credentials the
 * function is given, at the platform's own clock. What lets the role call is
 * one statement in infra/lambda.tf.
 *
 * WHAT IS TOLD. A fresh, live reading and no other: status "ok". A reading
 * that holds the last good numbers over a failed read is old numbers, and one
 * with no numbers says nothing.
 *
 * WHEN. When a window's whole percent or its reset has moved since the reading
 * last told for that member, or a quarter of an hour has passed. What was last
 * told is the row `TOLD#<memberId>/signal-quota`, written only once Signal has
 * taken the reading, so one it did not take is offered again a minute later.
 *
 * TAKEN IS WHAT SIGNAL SAYS IT IS. Signal answers 200 to a call whose one
 * reading it refused (read by a clock more than five minutes ahead of its own,
 * or more than a day behind), and names the refusal in its answer. So the
 * answer is read, under the same bound and a size cap, for two things only:
 * whether anything was refused, and how many readings it counted. A reading
 * Signal refused is not kept as told, and the log says `refused`.
 *
 * WHO IT IS OF. A fleet member, by its id, and the name the operator gave it,
 * and the account the member is signed in to, as the member found out from
 * Anthropic's profile endpoint: the digest of the login's address (`login`,
 * src/anthropic-usage.ts `loginDigest`), never the address. Signal matches the
 * digest to the subscription whose address it holds, so a machine that switches
 * logins is counted for its new account by its next reading. A member that has
 * not learned its account sends none, and Signal then counts the reading for
 * the account the member is assigned to there. A name that holds an address is
 * not sent. A change of account is told at once, as a change of numbers is.
 *
 * IT NEVER HOLDS A MEMBER UP. The request and its answer are given three
 * seconds between them and no more, and whatever goes wrong is a log line
 * naming the kind of failure: never a credential, the body, the address or
 * what Signal answered.
 *
 * UNCONFIGURED, IT IS QUIET. With no address, or with no credentials to sign
 * as (a platform run on a desk, a test), nothing is asked of anything: nothing
 * is read from the table, written or sent.
 */

/** The AWS service a call to an API Gateway route is signed for. */
export const SIGNAL_TELL_SERVICE = "execute-api";
/** Signal is given this long to answer, and a member's post waits no longer for it. */
export const SIGNAL_TELL_TIMEOUT_MS = 3_000;
/** An unchanged reading is told again once this long has passed, so Signal knows the member still reads. */
export const SIGNAL_RETELL_AFTER_MS = 15 * 60_000;
/** Signal takes at most this many windows in one reading. */
export const SIGNAL_MAX_WINDOWS = 8;
/** No more of Signal's answer is read than this: an answer to one reading is a few hundred bytes. */
export const SIGNAL_MAX_ANSWER_BYTES = 16 * 1024;

const TOLD_ROW = "signal-quota";
const toldPartition = (memberId: string): string => `TOLD#${memberId}`;

/** A window's id as Signal takes one: a plain lower-case name. */
const WINDOW_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** The windows every account's gauge reads: never the ones left out when a reading carries too many. */
const FIRST_WINDOWS: readonly string[] = ["five_hour", "seven_day"];
/** A member's name is sent no longer than this. */
const MAX_NAME_LENGTH = 64;
/** The instants a date can stand for. */
const MAX_DATE_MS = 8.64e15;
/** Two readings of one window can disagree on its reset by a fraction of a second. */
const SAME_RESET_WITHIN_MS = 60_000;

interface QuotaWindow {
  usedPercent: number;
  resetsAtMs: number | null;
}

interface QuotaReading {
  fetchedAtMs: number;
  windows: Record<string, QuotaWindow>;
  /** The digest of the login's address, where the member knows it. */
  login?: string;
}

/** A login's digest as a member sends it: SHA-256, in hex. */
const LOGIN_DIGEST = /^[0-9a-f]{64}$/;

/** The member a reading is of: the two things Shipyard knows about whose it is. */
export interface QuotaMember {
  id: string;
  name: string;
}

/** What Signal is sent: the body of `POST /role/tell/shipyard`. */
export interface SignalQuotaReport {
  /** When this was sent. */
  at: string;
  quotas: Array<{
    provider: "anthropic";
    member: string;
    /** The member's operator-set name; absent when it holds an address. */
    name?: string;
    /** When the member took the reading. */
    readAt: string;
    /** The digest of the login's address: which account the reading is of. Absent when the member does not know. */
    login?: string;
    windows: Record<string, { usedPct: number; resetsAt: string | null }>;
  }>;
}

function instant(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS ? value : null;
}

function windowOf(value: unknown): QuotaWindow | null {
  if (typeof value !== "object" || value === null) return null;
  const fields = value as Record<string, unknown>;
  const usedPercent = fields["usedPercent"];
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return null;
  const resetsAt = fields["resetsAtMs"];
  const resetsAtMs = resetsAt === null || resetsAt === undefined ? null : instant(resetsAt);
  if (resetsAtMs === null && resetsAt !== null && resetsAt !== undefined) return null;
  return { usedPercent: Math.min(100, Math.max(0, usedPercent)), resetsAtMs };
}

/**
 * The windows of a reading: every one it carries, or, from a member that
 * reads only the window its gauge shows, that one. The gauge's two come first
 * and no more are kept than Signal takes.
 */
function windowsOf(data: Record<string, unknown>): Record<string, QuotaWindow> {
  const carried = data["windows"];
  const source: Record<string, unknown> =
    typeof carried === "object" && carried !== null && !Array.isArray(carried)
      ? (carried as Record<string, unknown>)
      : typeof data["window"] === "string"
        ? { [data["window"]]: { usedPercent: data["usedPercent"], resetsAtMs: data["resetsAtMs"] } }
        : {};
  const ids = [
    ...FIRST_WINDOWS.filter((id) => Object.hasOwn(source, id)),
    ...Object.keys(source).filter((id) => !FIRST_WINDOWS.includes(id)),
  ];
  const windows: Record<string, QuotaWindow> = {};
  for (const id of ids) {
    if (Object.keys(windows).length >= SIGNAL_MAX_WINDOWS) break;
    if (!WINDOW_ID.test(id)) continue;
    const window = windowOf(source[id]);
    if (window !== null) windows[id] = window;
  }
  return windows;
}

/**
 * The reading in a batch of a member's events that is worth telling: the last
 * `usage-update` that is live. Null when there is none, which is nearly every
 * batch, so this is all that is done for one.
 */
export function freshQuotaReading(events: readonly WireEvent[]): QuotaReading | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type !== "usage-update") continue;
    const data = event.data;
    // A held reading is the last good one's numbers under a failed read.
    if (data["status"] !== "ok" || data["heldFromMs"] !== undefined) continue;
    const fetchedAtMs = instant(data["fetchedAtMs"]);
    if (fetchedAtMs === null) continue;
    const windows = windowsOf(data);
    if (Object.keys(windows).length === 0) continue;
    const login = data["login"];
    return { fetchedAtMs, windows, ...(typeof login === "string" && LOGIN_DIGEST.test(login) ? { login } : {}) };
  }
  return null;
}

/** What is compared of a window from one telling to the next: its whole percent and its reset. */
interface ToldWindow {
  pct: number;
  resetsAtMs: number | null;
}

function toldWindows(reading: QuotaReading): Record<string, ToldWindow> {
  return Object.fromEntries(Object.entries(reading.windows).map(([id, window]) =>
    [id, { pct: Math.round(window.usedPercent), resetsAtMs: window.resetsAtMs }]));
}

function sameReset(a: number | null, b: number | null): boolean {
  return a === null || b === null ? a === b : Math.abs(a - b) < SAME_RESET_WITHIN_MS;
}

/** Whether a reading says anything Signal was not last told, or it is time Signal heard again. */
function due(row: Record<string, unknown> | null, now: Record<string, ToldWindow>, login: string | null, nowMs: number): boolean {
  if (row === null) return true;
  // Another account is news however little its numbers moved.
  if ((typeof row["login"] === "string" ? row["login"] : null) !== login) return true;
  const toldAtMs = typeof row["at"] === "string" ? Date.parse(row["at"]) : Number.NaN;
  // A clock that went backwards is no reason to keep quiet.
  if (!Number.isFinite(toldAtMs) || nowMs - toldAtMs >= SIGNAL_RETELL_AFTER_MS || nowMs < toldAtMs) return true;
  const before = row["windows"];
  if (typeof before !== "object" || before === null) return true;
  const told = before as Record<string, Partial<ToldWindow> | undefined>;
  const ids = Object.keys(now);
  if (ids.length !== Object.keys(told).length) return true;
  return ids.some((id) => {
    const was = told[id];
    return was === undefined || was.pct !== now[id]!.pct || !sameReset(was.resetsAtMs ?? null, now[id]!.resetsAtMs);
  });
}

/** The member's name as it may be sent: null when it is blank or holds an address. */
function sendableName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.includes("@")) return null;
  return trimmed.slice(0, MAX_NAME_LENGTH);
}

/** The body Signal is sent for one member's reading. */
export function signalQuotaReport(member: QuotaMember, reading: QuotaReading, nowMs: number): SignalQuotaReport {
  const name = sendableName(member.name);
  return {
    at: iso(nowMs),
    quotas: [{
      provider: "anthropic",
      member: member.id,
      ...(name !== null ? { name } : {}),
      readAt: iso(reading.fetchedAtMs),
      ...(reading.login !== undefined ? { login: reading.login } : {}),
      windows: Object.fromEntries(Object.entries(reading.windows).map(([id, window]) =>
        [id, { usedPct: window.usedPercent, resetsAt: window.resetsAtMs === null ? null : iso(window.resetsAtMs) }])),
    }],
  };
}

/** Where Signal is told, when the function is given a place it may sign a request to: https, with no query string. */
function tellUrl(p: Platform): string | null {
  const configured = p.settings.signalTellUrl;
  if (typeof configured !== "string" || configured.trim() === "") return null;
  try {
    const url = new URL(configured.trim());
    return url.protocol === "https:" && url.search === "" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** What kind of failure this was, in a word: the only thing of it that is logged. */
function failureClass(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return /^[A-Za-z]{1,40}$/.test(name) ? name : "Error";
}

/** What giving up on Signal is called in the log. */
class TimeoutError extends Error {
  constructor() {
    super("Signal did not answer in time");
    this.name = "TimeoutError";
  }
}

/**
 * Ask, and wait `timeoutMs` at most. The request is told to stop when the time
 * is up, and is let go of then whether it heeds that or not. The timer is one
 * the process waits on (`AbortSignal.timeout`'s is not), so a request that
 * holds nothing open is still waited out, not dropped.
 */
async function bounded<T>(ask: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new TimeoutError();
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });
  try {
    const request = ask(controller.signal);
    // Let go of after the time is up, it may still fail: that is nobody's to hear.
    request.catch(() => {});
    return await Promise.race([request, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The region an API Gateway address is in, read from its own host
 * (`<id>.execute-api.<region>.amazonaws.com`), or null for any other host. A
 * request is signed for the region of the API it goes to, which need not be
 * the region the function runs in.
 */
function apiRegion(url: string): string | null {
  return /^[a-z0-9]+\.execute-api\.([a-z0-9-]+)\.amazonaws\.com$/.exec(new URL(url).hostname)?.[1] ?? null;
}

/** What Signal's answer is read for: nothing of it is kept or logged. */
type Answer = "taken" | "refused" | "unread";

/** A count in Signal's answer: a whole number of readings, or none. */
function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Whether Signal took the one reading it was sent, by its answer: nothing
 * refused, and the reading counted as kept, as one it already had (`repeated`)
 * or as older than one it has (`superseded`). An answer that is no JSON object,
 * or longer than an answer to one reading could be, is not taken as a yes.
 */
async function answerOf(response: Response): Promise<Answer> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "unread";
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > SIGNAL_MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      return "unread";
    }
    chunks.push(value);
  }
  let answer: unknown;
  try {
    answer = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return "unread";
  }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return "unread";
  const fields = answer as Record<string, unknown>;
  const refused = fields["refused"];
  if (refused !== undefined && !(Array.isArray(refused) && refused.length === 0)) return "refused";
  return count(fields["readings"]) + count(fields["repeated"]) + count(fields["superseded"]) > 0 ? "taken" : "refused";
}

/**
 * Tell Signal the live quota reading in a batch of a member's events, if
 * there is one and it is due. Never throws and never takes much longer than
 * `SIGNAL_TELL_TIMEOUT_MS`: the member's post is answered either way.
 */
export async function tellSignalQuota(p: Platform, member: QuotaMember, events: readonly WireEvent[]): Promise<void> {
  // First, and for nearly every post the whole of it: is there a reading here at all?
  const reading = freshQuotaReading(events);
  if (reading === null) return;
  const url = tellUrl(p);
  if (url === null) return;

  try {
    const nowMs = p.now();
    const credentials = p.credentials();
    if (credentials === null) return;

    const windows = toldWindows(reading);
    if (!due(await p.table.get(toldPartition(member.id), TOLD_ROW), windows, reading.login ?? null, nowMs)) return;

    const body = JSON.stringify(signalQuotaReport(member, reading, nowMs));
    // The request and the reading of its answer share the one bound.
    const told = await bounded(async (signal) => {
      const response = await p.fetch(url, {
        method: "POST",
        headers: signedHeaders({
          method: "POST",
          url,
          body,
          service: SIGNAL_TELL_SERVICE,
          headers: { "content-type": "application/json" },
          credentials: { ...credentials, region: apiRegion(url) ?? credentials.region },
          nowMs,
        }),
        body,
        // A signed request goes where it was configured to go and nowhere a redirect points.
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        // What a failure says is never read.
        await response.body?.cancel().catch(() => {});
        return { status: response.status, answer: null };
      }
      return { status: response.status, answer: await answerOf(response) };
    }, SIGNAL_TELL_TIMEOUT_MS);
    if (told.answer === null) {
      p.log(`signal tell ${member.id}: HTTP ${told.status}`);
      return;
    }
    if (told.answer !== "taken") {
      // Not taken, the reading is offered again with the next: a member whose clock is wrong says so every minute.
      p.log(`signal tell ${member.id}: ${told.answer === "refused" ? "refused" : "answer unread"}`);
      return;
    }
    await p.table.put({
      PK: toldPartition(member.id),
      SK: TOLD_ROW,
      at: iso(nowMs),
      readAt: iso(reading.fetchedAtMs),
      windows,
      ...(reading.login !== undefined ? { login: reading.login } : {}),
    });
  } catch (error) {
    p.log(`signal tell ${member.id}: ${failureClass(error)}`);
  }
}

/** Forget what Signal was last told of a member: it has been retired. */
export async function forgetTold(p: Platform, memberId: string): Promise<void> {
  await p.table.delete(toldPartition(memberId), TOLD_ROW);
}
