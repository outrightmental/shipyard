import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AwsCredentials } from "./sigv4.js";
import type { Table } from "./store.js";

/**
 * Everything the platform reaches outside itself, in one place.
 *
 * The function's handler builds one of these from its environment (the table,
 * API Gateway's connection management, SSM, `fetch`, the credentials of the
 * role it runs as); the tests build one from a table in memory, a list that
 * remembers what was pushed, and a `fetch` that plays GitHub. Nothing else in
 * src/platform/ reaches AWS but through it.
 */
export interface Platform {
  table: Table;
  sockets: Sockets;
  secrets: Secrets;
  /** For GitHub's API, Outright Mental ID's key set and the telling of Signal. */
  fetch: typeof fetch;
  /**
   * What the platform signs a request to AWS as (signal.ts): the credentials of
   * the role the function runs as, and its region. Null where there is no role,
   * on a desk or in a test, and then nothing is signed or sent.
   */
  credentials(): AwsCredentials | null;
  /** Epoch millis. */
  now(): number;
  /** `bytes` random bytes, as hex. */
  random(bytes: number): string;
  settings: PlatformSettings;
  /** Who an Outright Mental ID access token says a console is; throws a `PlatformError` when it says no one. */
  verifyOperator(token: string): Promise<Operator>;
  log(line: string): void;
}

export interface PlatformSettings {
  /** The commit this function was deployed from; null when it was applied by hand. */
  release: string | null;
  /** https://shipyard.outright.io */
  publicUrl: string;
  /** wss://ws.shipyard.outright.io */
  publicWs: string;
  /**
   * Where Signal is told each member's reading of its Claude account's quota
   * (signal.ts): the route of Signal's API that takes a call signed as a role,
   * at the API's own address, ending /role/tell/shipyard. Null when the
   * function is given none, and then nothing is told.
   */
  signalTellUrl: string | null;
  /**
   * The label a runner member's runners carry, and that a workflow's
   * `runs-on` names to run on one (`SHIPYARD_RUNNER_LABEL`). Absent means
   * `DEFAULT_RUNNER_LABEL`.
   */
  runnerLabel?: string;
}

/** The open sockets, as the platform pushes to them. */
export interface Sockets {
  /** Send `message` down a connection. False when the connection is gone. */
  post(connectionId: string, message: unknown): Promise<boolean>;
}

/** The secrets the platform keeps out of its table: the GitHub App's credentials. */
export interface Secrets {
  get(name: string): Promise<string | null>;
  put(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

/**
 * Secrets kept in memory for a while once read, so the function does not ask
 * its secret store for the app's key on every request.
 *
 * Only what was found is kept. That a secret is missing is asked again every
 * time: it is rare, and "missing" remembered would outlast the moment the
 * secret is written by another instance of the function. What is kept is
 * safe to keep only because a name's value never changes — see
 * `secretNameFor` in github-app.ts.
 */
export function cachedSecrets(inner: Secrets, options: { keepMs?: number; now?: () => number } = {}): Secrets {
  const keepMs = options.keepMs ?? 5 * 60_000;
  const now = options.now ?? Date.now;
  const kept = new Map<string, { value: string; atMs: number }>();
  return {
    async get(name) {
      const hit = kept.get(name);
      if (hit && now() - hit.atMs < keepMs) return hit.value;
      const value = await inner.get(name);
      if (value === null) kept.delete(name);
      else kept.set(name, { value, atMs: now() });
      return value;
    },
    async put(name, value) {
      await inner.put(name, value);
      kept.set(name, { value, atMs: now() });
    },
    async delete(name) {
      await inner.delete(name);
      kept.delete(name);
    },
  };
}

/** A signed-in operator, as their Outright Mental ID token names them. */
export interface Operator {
  /** The account's id at Outright Mental ID (om_...). */
  sub: string;
  email: string | null;
  /** The name the person chose there; shown in the console in place of the address. */
  callSign: string | null;
}

/** A refusal the caller is told about: an HTTP status, a stable code, and a sentence. */
export class PlatformError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** What to do about it, when there is something. */
    readonly remedy?: string,
  ) {
    super(message);
    this.name = "PlatformError";
  }
}

export function refuse(status: number, code: string, message: string, remedy?: string): never {
  throw new PlatformError(status, code, message, remedy);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Whether two hex digests are the same, in time that does not depend on where they differ. */
export function sameDigest(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}
