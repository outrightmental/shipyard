import WebSocket from "ws";
import type { DashboardEvent, EventEmitter } from "../event-emitter.js";
import { HEARTBEAT_MS, type MemberAck, type MemberNote, type MemberPush } from "../shared/protocol.js";
import { replayOp, type WireEvent } from "../shared/replay-cache.js";
import { PlatformRefusal, type MemberReport, type PlatformClient } from "./platform-client.js";

/**
 * A fleet member's line to Shipyard.
 *
 * Up, over HTTPS: every event the engine pool emits — the same events the
 * member's own dashboard is drawn from — in the order they happened, a batch
 * at a time, each batch sent only once the one before it has been taken. And
 * a heartbeat when there has been nothing to say for a while.
 *
 * Events are gathered before they are sent. One a person is waiting on (an
 * approval, a hold, a shutdown, an error) goes within a second, and takes
 * everything gathered before it along; the rest wait up to `GATHER_MS` for
 * company. Until 2026-12-06 every event waited only 400 ms, and a busy member
 * posted 2,900 times an hour with one event in almost every post: a Lambda
 * call and a member-row write each. Gathered, it posts a few hundred times.
 *
 * Down, over a socket: what cannot wait for the next heartbeat. That its
 * configuration changed, a decision an operator made, a release.
 *
 * The two are independent on purpose. A member whose socket is down still
 * reports, and still learns that its configuration or the platform's commit
 * changed, because every answer to a post says both. A member that cannot
 * reach the platform at all carries on working with what it has, keeps what
 * a dashboard would need to be brought up to date with, lets the rest go, and
 * sends it when the platform is back.
 */

/** An event a person is waiting on is sent within this long, with everything gathered before it. */
export const PROMPT_MS = 1_000;
/**
 * Any other event waits at most this long for others to join it. Equal to the
 * system reading's interval and to how often the platform writes that a member
 * was seen (src/platform/fleet.ts), so a busy member's posts cost one member-row
 * write each and carry one reading of its machine.
 */
export const GATHER_MS = 15_000;
/**
 * The events a person is waiting on, or that change what the fleet may do:
 * sent within `PROMPT_MS`. The rest (the log, readings, progress) can wait.
 */
export const PROMPT_EVENTS: ReadonlySet<string> = new Set([
  "workflow-approval",
  "pull-request-approval",
  "pull-request-approve",
  "work-hold",
  "work-hold-cleared",
  "github-rate-limit",
  "github-rate-limit-cleared",
  "action-error",
  "cylinder-cancel",
  "project-removed",
  "shutdown-requested",
  "engine-shutdown",
  "app-shutdown",
]);
/** At most this many events in one post (the platform takes 500); a queue this long is sent at once. */
export const MAX_BATCH = 200;
/** A batch is cut before its JSON passes this, so no post is ever too large to take. */
export const MAX_BATCH_BYTES = 512 * 1024;
/** With more than this waiting, the platform has been out of reach a while: what is only history is let go. */
export const MAX_QUEUE = 2_000;
/** The lines of history kept through an outage, so the log is not blank when it ends. */
export const KEEP_HISTORY = 200;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const SOCKET_RETRY_FIRST_MS = 3_000;
const SOCKET_RETRY_MAX_MS = 60_000;
/** API Gateway closes a socket that has said nothing for ten minutes. */
const SOCKET_PING_MS = 4 * 60_000;

/**
 * What is worth keeping of a queue that has grown past what will be sent in
 * good time: every event a dashboard is brought up to date with — only the
 * last under each key, and every one that clears a key, in order — and the
 * most recent lines of history.
 */
export function compactQueue(queue: readonly WireEvent[], keepHistory = KEEP_HISTORY): WireEvent[] {
  const lastUnderKey = new Map<string, number>();
  const history: number[] = [];
  queue.forEach((event, index) => {
    const op = replayOp(event);
    if (op.set !== undefined) lastUnderKey.set(op.set, index);
    else if (op.delete === undefined) history.push(index);
  });
  const keptHistory = new Set(history.slice(-keepHistory));
  return queue.filter((event, index) => {
    const op = replayOp(event);
    if (op.set !== undefined) return lastUnderKey.get(op.set) === index;
    if (op.delete !== undefined) return true;
    return keptHistory.has(index);
  });
}

export interface UplinkOptions {
  client: PlatformClient;
  /** The engine pool's emitter: everything it emits is reported. */
  emitter: EventEmitter;
  wsUrl: string;
  token: string;
  /** The id of this process. */
  boot: string;
  commit: string | null;
  /** Every answer from the platform: its commit, and this member's configuration's version. */
  onAck: (ack: MemberAck) => void;
  /** What the platform pushes down the socket. */
  onPush: (push: MemberPush) => void;
  /** The platform no longer takes this machine's token. */
  onUnenrolled: (refusal: PlatformRefusal) => void;
  log: (line: string) => void;
  /** For tests: a socket that is not one. */
  openSocket?: (url: string, token: string) => WebSocket;
  heartbeatMs?: number;
  /** For tests: `PROMPT_MS`. */
  promptMs?: number;
  /** For tests: `GATHER_MS`. */
  gatherMs?: number;
}

export class Uplink {
  private queue: WireEvent[] = [];
  private pumping = false;
  private stopped = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** When what is queued must be sent by, epoch millis; null with nothing queued that is not already on its way. */
  private dueAtMs: number | null = null;
  private beatTimer: ReturnType<typeof setInterval> | null = null;
  private lastPostAtMs = 0;
  private retryMs = RETRY_FIRST_MS;
  private unsubscribe: (() => void) | null = null;
  private readonly notes = new Map<string, string>();
  /** The Claude account this member is logged in to, as it last found out; undefined until it has. */
  private claudeAccount: string | null | undefined = undefined;
  private wasUnreachable = false;

  private socket: WebSocket | null = null;
  private socketRetryMs = SOCKET_RETRY_FIRST_MS;
  private socketTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: UplinkOptions) {}

  // ── What the member says about itself ──────────────────────────────────────

  /** Something wrong with this member that an operator should see, or — with null — that it no longer is. */
  setNote(code: string, message: string | null): void {
    if (message === null) {
      if (!this.notes.delete(code)) return;
    } else {
      if (this.notes.get(code) === message) return;
      this.notes.set(code, message);
    }
    // Said now rather than at the next heartbeat.
    void this.beat();
  }

  /**
   * Which Claude account this member is logged in to: its address, or null
   * when it is logged in to none. Said with every post from here on, so the
   * platform has it again whatever it missed; a change is said at once.
   */
  setClaudeAccount(email: string | null): void {
    if (this.claudeAccount === email) return;
    this.claudeAccount = email;
    void this.beat();
  }

  private report(): MemberReport {
    const notes: Array<Pick<MemberNote, "code" | "message">> = [...this.notes].map(([code, message]) => ({ code, message }));
    return {
      boot: this.options.boot,
      commit: this.options.commit,
      notes,
      ...(this.claudeAccount !== undefined ? { claudeAccount: this.claudeAccount } : {}),
    };
  }

  // ── Up ─────────────────────────────────────────────────────────────────────

  start(): void {
    this.stopped = false;
    this.unsubscribe = this.options.emitter.subscribe((event) => this.enqueue(event));
    this.beatTimer = setInterval(() => {
      if (this.pumping || Date.now() - this.lastPostAtMs < (this.options.heartbeatMs ?? HEARTBEAT_MS)) return;
      // Events waiting for company are a better heartbeat than none.
      if (this.queue.length > 0) this.sendNow();
      else void this.beat();
    }, Math.min(5_000, this.options.heartbeatMs ?? HEARTBEAT_MS));
    this.beatTimer.unref?.();
    this.connectSocket();
  }

  private enqueue(event: DashboardEvent): void {
    if (this.stopped) return;
    this.queue.push(event);
    if (this.queue.length > MAX_QUEUE) this.queue = compactQueue(this.queue);
    const waitMs = this.queue.length >= MAX_BATCH ? 0
      : PROMPT_EVENTS.has(event.type) ? (this.options.promptMs ?? PROMPT_MS)
      : (this.options.gatherMs ?? GATHER_MS);
    const dueAtMs = Date.now() + waitMs;
    if (this.dueAtMs === null || dueAtMs < this.dueAtMs) {
      this.dueAtMs = dueAtMs;
      this.arm();
    }
  }

  /** Set the timer for when what is queued is due. A post on its way arms it again when it is done. */
  private arm(): void {
    if (this.pumping || this.stopped || this.dueAtMs === null) return;
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.sendNow(), Math.max(0, this.dueAtMs - Date.now()));
    this.flushTimer.unref?.();
  }

  /** Send everything queued now, whenever it was due. */
  private sendNow(): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    void this.pump();
  }

  /** The next batch: as many of the events at the head of the queue as one post takes. */
  private nextBatch(): WireEvent[] {
    const batch: WireEvent[] = [];
    let bytes = 0;
    for (const event of this.queue) {
      const size = Buffer.byteLength(JSON.stringify(event)) + 1;
      if (batch.length > 0 && (batch.length >= MAX_BATCH || bytes + size > MAX_BATCH_BYTES)) break;
      batch.push(event);
      bytes += size;
    }
    return batch;
  }

  /**
   * Send what is waiting, a batch at a time, in order. Never throws. What is
   * queued while a post is on its way is not owed by this pump: it waits for
   * its own time, unless enough of it has gathered to fill a batch.
   */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    this.dueAtMs = null;
    let owed = this.queue.length;
    try {
      while (!this.stopped && this.queue.length > 0) {
        // A queue compacted through an outage owes no more than it holds.
        owed = Math.min(owed, this.queue.length);
        if (owed === 0 && this.queue.length < MAX_BATCH && (this.dueAtMs === null || this.dueAtMs > Date.now())) break;
        const batch = this.nextBatch();
        try {
          const ack = await this.options.client.events(this.report(), batch);
          this.queue.splice(0, batch.length);
          owed = Math.max(0, owed - batch.length);
          this.posted(ack);
        } catch (error) {
          const before = this.queue.length;
          if (!(await this.failed(error, batch.length))) return;
          owed = Math.max(0, owed - Math.max(0, before - this.queue.length));
        }
      }
    } finally {
      this.pumping = false;
      if (this.queue.length > 0 && !this.stopped) {
        this.dueAtMs ??= Date.now() + (this.options.gatherMs ?? GATHER_MS);
        this.arm();
      } else {
        this.dueAtMs = null;
      }
    }
  }

  private posted(ack: MemberAck): void {
    this.lastPostAtMs = Date.now();
    this.retryMs = RETRY_FIRST_MS;
    if (this.wasUnreachable) {
      this.wasUnreachable = false;
      this.options.log("Shipyard is reachable again: reporting resumes.");
    }
    this.options.onAck(ack);
  }

  /**
   * A post did not go through. Returns whether to carry on with the queue:
   * after a wait when the platform may be back, at once when the batch itself
   * was the trouble (it is dropped), and not at all when the platform no
   * longer takes this machine's token.
   */
  private async failed(error: unknown, batchLength: number): Promise<boolean> {
    const refusal = error instanceof PlatformRefusal ? error : new PlatformRefusal(0, "ERROR", error instanceof Error ? error.message : String(error));
    if (refusal.unenrolled) {
      this.stopped = true;
      this.options.onUnenrolled(refusal);
      return false;
    }
    if (!refusal.transient) {
      // Nothing about a batch the platform refuses outright will be different next time.
      this.options.log(`Shipyard refused ${batchLength} event(s) (${refusal.code}): ${refusal.message}. Dropped.`);
      this.queue.splice(0, batchLength);
      return true;
    }
    if (!this.wasUnreachable) {
      this.wasUnreachable = true;
      this.options.log(`${refusal.message}. Work carries on; reporting resumes when it is back.`);
    }
    await new Promise<void>((resolve) => { setTimeout(resolve, this.retryMs).unref?.(); });
    this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
    return !this.stopped;
  }

  /** Say it is still there. Never throws. */
  async beat(): Promise<void> {
    if (this.stopped || this.pumping) return;
    try {
      this.posted(await this.options.client.beat(this.report()));
    } catch (error) {
      if (error instanceof PlatformRefusal && error.unenrolled) {
        this.stopped = true;
        this.options.onUnenrolled(error);
      }
      // Anything else: the next heartbeat tries again.
    }
  }

  /** Send everything that is waiting, for as long as `timeoutMs`: before the process exits. */
  async flush(timeoutMs = 5_000): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const deadline = Date.now() + timeoutMs;
    // Whatever is queued is due now, and so is all that joins it while this waits.
    this.dueAtMs = 0;
    void this.pump();
    while ((this.pumping || this.queue.length > 0) && Date.now() < deadline && !this.stopped) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
      if (!this.pumping && this.queue.length > 0) {
        this.dueAtMs = 0;
        void this.pump();
      }
    }
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.flush();
    this.stopped = true;
    for (const timer of [this.flushTimer, this.socketTimer]) if (timer !== null) clearTimeout(timer);
    for (const timer of [this.beatTimer, this.pingTimer]) if (timer !== null) clearInterval(timer);
    this.flushTimer = this.socketTimer = null;
    this.dueAtMs = null;
    this.beatTimer = this.pingTimer = null;
    this.socket?.removeAllListeners();
    this.socket?.close();
    this.socket = null;
  }

  // ── Down ───────────────────────────────────────────────────────────────────

  private connectSocket(): void {
    if (this.stopped || !this.options.wsUrl) return;
    const open = this.options.openSocket ?? ((url, token) => new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 15_000 }));
    let socket: WebSocket;
    try {
      socket = open(this.options.wsUrl, this.options.token);
    } catch (error) {
      this.options.log(`Shipyard's socket could not be opened: ${error instanceof Error ? error.message : String(error)}`);
      this.retrySocket();
      return;
    }
    this.socket = socket;
    socket.on("open", () => {
      this.socketRetryMs = SOCKET_RETRY_FIRST_MS;
      this.pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "ping" }));
      }, SOCKET_PING_MS);
      this.pingTimer.unref?.();
    });
    socket.on("message", (data: WebSocket.RawData) => {
      let push: MemberPush;
      try {
        push = JSON.parse(data.toString()) as MemberPush;
      } catch {
        return;
      }
      if (typeof push !== "object" || push === null || typeof push.t !== "string") return;
      try {
        this.options.onPush(push);
      } catch (error) {
        this.options.log(`a push from Shipyard could not be acted on: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    // An error is followed by a close, which is what is acted on.
    socket.on("error", () => undefined);
    socket.on("close", () => {
      if (this.pingTimer !== null) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.socket === socket) this.socket = null;
      this.retrySocket();
    });
  }

  private retrySocket(): void {
    if (this.stopped || this.socketTimer !== null) return;
    this.socketTimer = setTimeout(() => {
      this.socketTimer = null;
      this.connectSocket();
    }, this.socketRetryMs);
    this.socketTimer.unref?.();
    this.socketRetryMs = Math.min(SOCKET_RETRY_MAX_MS, this.socketRetryMs * 2);
  }
}
