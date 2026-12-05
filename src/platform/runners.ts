import { memberKindOf, parseRunnerName, type RunnerQueue } from "../shared/protocol.js";
import type { WireEvent } from "../shared/replay-cache.js";
import { getMember, runnerLabel, type ConnectionRow, type MemberRow } from "./fleet.js";
import { listOrgRunners, type OrgRunner } from "./github-app.js";
import { iso, type Platform } from "./platform.js";
import { relayEvents } from "./relay.js";
import type { Row } from "./store.js";

/**
 * What runner members run: the organization's GitHub Actions jobs, as GitHub
 * tells the app of them (the `workflow_job` webhook), drawn on the dashboard
 * as the runner member's own engines.
 *
 * A runner member is a Linux machine keeping copies of GitHub's runner
 * registered to the organization, each named for the member and its place in
 * it (`runnerName`), each one of the member's cylinders. It knows nothing of
 * the jobs it runs — its runners take them from GitHub, not from it — so the
 * platform says what they are doing, in the member's name, with the very
 * events an engine pool emits for an action:
 *
 *   a job starts on runner n     action-start   (cylinder n, its job as the work)
 *   it ends                      action-complete, or action-error when it failed,
 *                                then engine-idle
 *
 * They go through the relay like any member's events, so the console's
 * reducer and field draw them unchanged, and a console opened later is
 * brought up to date from the same cache.
 *
 * Only jobs that asked for the runner label (`runnerLabel`), or ran on one of
 * a runner member's runners, are kept: the rest are GitHub's own runners'
 * business. A job is kept until a day after it was queued, which is longer
 * than GitHub lets a job wait.
 *
 * Rows: `RUNJOB/<job id>`.
 */

const RUNJOB = "RUNJOB";
const JOB_TTL_MS = 24 * 60 * 60_000;
/** A job that ended is remembered this long, so a start GitHub delivers after its end cannot bring it back. */
const ENDED_TTL_MS = 60 * 60_000;
/**
 * A job GitHub says nothing more about, on a runner GitHub says is not busy,
 * is taken to have ended after this: its end was not delivered. Long enough
 * for a job that has just started not to be ended by a list read a moment
 * before GitHub marked its runner busy.
 */
const ENDED_UNSAID_AFTER_MS = 3 * 60_000;

type JobStatus = "queued" | "in_progress" | "completed";

const RANK: Record<JobStatus, number> = { queued: 0, in_progress: 1, completed: 2 };

export interface JobRow extends Row {
  jobId: number;
  runId: number;
  repo: string;
  workflow: string;
  name: string;
  branch: string | null;
  url: string;
  status: JobStatus;
  conclusion: string | null;
  queuedAt: string;
  startedAt: string | null;
  runnerName: string | null;
}

/** A job's work, as the action-start the dashboard draws it from carries it. */
export interface JobRef {
  id: number;
  runId: number;
  title: string;
  workflow: string;
  name: string;
  url: string;
  branch: string | null;
}

const text = (value: unknown, max = 200): string => (typeof value === "string" ? value.slice(0, max) : "");
const whole = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null);

/** What a job is called on the dashboard: its workflow and its own name, once when they are the same. */
export function jobTitle(workflow: string, name: string): string {
  if (!workflow) return name || "job";
  if (!name || name.toLowerCase() === workflow.toLowerCase()) return workflow;
  return `${workflow} · ${name}`;
}

function refOf(row: JobRow): JobRef {
  return {
    id: row.jobId,
    runId: row.runId,
    title: jobTitle(row.workflow, row.name),
    workflow: row.workflow,
    name: row.name,
    url: row.url,
    branch: row.branch,
  };
}

/** Whether a row is still to be read: DynamoDB removes an expired row when it gets to it, which can be days. */
function live(row: Row, nowMs: number): boolean {
  return row.ttl === undefined || row.ttl > Math.floor(nowMs / 1000);
}

async function jobRows(p: Platform): Promise<JobRow[]> {
  const nowMs = p.now();
  return ((await p.table.query(RUNJOB)) as JobRow[]).filter((row) => live(row, nowMs));
}

/** The jobs waiting for a runner member's runner, as the console's notices read them. */
export function queueOf(label: string, rows: readonly JobRow[]): RunnerQueue {
  const queued = rows.filter((row) => row.status === "queued").map((row) => row.queuedAt).sort();
  return { label, waiting: queued.length, oldestQueuedAt: queued[0] ?? null };
}

export async function runnerQueue(p: Platform): Promise<RunnerQueue> {
  return queueOf(runnerLabel(p), await jobRows(p));
}

function sameQueue(a: RunnerQueue, b: RunnerQueue): boolean {
  return a.waiting === b.waiting && a.oldestQueuedAt === b.oldestQueuedAt;
}

// ── The events a runner member's cylinders are drawn from ────────────────────

function startEvent(p: Platform, member: MemberRow, index: number, row: JobRow): WireEvent {
  const started = row.startedAt ? Date.parse(row.startedAt) : NaN;
  const job = refOf(row);
  return {
    type: "action-start",
    timestamp: iso(p.now()),
    data: {
      actionIndex: index,
      totalActions: member.maxConcurrency,
      type: "workflow-job",
      // What the log says it started: the job, not the action's kind.
      description: `${job.title} on ${row.runnerName ?? "a runner"}`,
      repo: row.repo,
      issueTitle: job.title,
      startedAt: Number.isFinite(started) ? started : p.now(),
      job,
    },
  };
}

/** A conclusion GitHub gives a job that did not do what it was for. Cancelled and skipped are someone's choice, not a failure. */
const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

function endEvents(p: Platform, member: MemberRow, index: number, row: JobRow): WireEvent[] {
  const at = iso(p.now());
  const base = { actionIndex: index, totalActions: member.maxConcurrency, repo: row.repo };
  const ended: WireEvent = row.conclusion !== null && FAILED.has(row.conclusion)
    ? { type: "action-error", timestamp: at, data: { ...base, error: `${jobTitle(row.workflow, row.name)}: ${row.conclusion.replace(/_/g, " ")}` } }
    : { type: "action-complete", timestamp: at, data: base };
  return [ended, { type: "engine-idle", timestamp: at, data: { engineIndex: index - 1, reason: "idle" } }];
}

/** The runner member a runner is, and its place in it: null for a runner that is no active runner member's. */
async function slotOf(p: Platform, name: string | null): Promise<{ member: MemberRow; index: number } | null> {
  const parsed = parseRunnerName(name);
  if (!parsed) return null;
  const member = await getMember(p, parsed.memberId);
  if (!member || member.status !== "active" || memberKindOf(member.kind) !== "runner") return null;
  return { member, index: parsed.index };
}

// ── GitHub says ──────────────────────────────────────────────────────────────

/**
 * Take in a `workflow_job` webhook. Returns whether the queue of jobs waiting
 * for a runner member changed in what the console's notice says of it, so
 * that the consoles are told only then.
 *
 * GitHub does not promise to deliver a job's events in order, so a job never
 * goes back: a start delivered after its end is dropped.
 */
export async function takeWorkflowJob(
  p: Platform,
  payload: Record<string, unknown>,
  connections?: readonly ConnectionRow[],
): Promise<{ queueChanged: boolean }> {
  const job = (typeof payload["workflow_job"] === "object" && payload["workflow_job"] !== null)
    ? payload["workflow_job"] as Record<string, unknown>
    : null;
  const repository = (typeof payload["repository"] === "object" && payload["repository"] !== null)
    ? payload["repository"] as Record<string, unknown>
    : null;
  const jobId = whole(job?.["id"]);
  if (!job || jobId === null) return { queueChanged: false };

  const action = text(payload["action"]);
  const status: JobStatus | null =
    action === "queued" || action === "waiting" ? "queued"
      : action === "in_progress" ? "in_progress"
        : action === "completed" ? "completed"
          : null;
  if (status === null) return { queueChanged: false };

  const label = runnerLabel(p).toLowerCase();
  const labels = Array.isArray(job["labels"]) ? job["labels"].map((value) => text(value, 100).toLowerCase()) : [];
  const runnerName = text(job["runner_name"], 100) || null;
  if (!labels.includes(label) && parseRunnerName(runnerName) === null) return { queueChanged: false };

  const before = await jobRows(p);
  const existing = before.find((row) => row.jobId === jobId) ?? null;
  if (existing && RANK[existing.status] >= RANK[status]) {
    // Said again, or said late. A runner GitHub names only now is still worth knowing.
    return { queueChanged: false };
  }

  const nowMs = p.now();
  const repo = text(repository?.["full_name"], 140) || existing?.repo || "";
  const row: JobRow = {
    PK: RUNJOB,
    SK: String(jobId),
    jobId,
    runId: whole(job["run_id"]) ?? existing?.runId ?? 0,
    repo,
    workflow: text(job["workflow_name"]) || existing?.workflow || "",
    name: text(job["name"]) || existing?.name || "",
    branch: text(job["head_branch"]) || existing?.branch || null,
    url: text(job["html_url"], 400) || existing?.url || "",
    status,
    conclusion: status === "completed" ? (text(job["conclusion"], 40) || null) : null,
    queuedAt: text(job["created_at"], 40) || existing?.queuedAt || iso(nowMs),
    startedAt: status === "queued" ? null : (text(job["started_at"], 40) || existing?.startedAt || iso(nowMs)),
    runnerName: runnerName ?? existing?.runnerName ?? null,
    ttl: Math.floor((nowMs + (status === "completed" ? ENDED_TTL_MS : JOB_TTL_MS)) / 1000),
  };
  await p.table.put(row);

  const after = before.filter((other) => other.jobId !== jobId).concat(row);
  if (status === "in_progress" && row.runnerName !== null) {
    // A runner runs one job at a time: one still said to be running on it ended unsaid.
    for (const other of after) {
      if (other.jobId !== jobId && other.status === "in_progress" && other.runnerName === row.runnerName) {
        await endUnsaid(p, other);
        other.status = "completed";
      }
    }
  }

  const slot = await slotOf(p, row.runnerName);
  if (slot) {
    if (status === "in_progress") {
      await relayEvents(p, slot.member.id, [startEvent(p, slot.member, slot.index, row)], connections);
    } else if (status === "completed" && existing?.status === "in_progress") {
      await relayEvents(p, slot.member.id, endEvents(p, slot.member, slot.index, row), connections);
    } else if (status === "completed") {
      // Its start was never heard: the cylinder may still show whatever ran before it.
      await relayEvents(p, slot.member.id, endEvents(p, slot.member, slot.index, row).slice(-1), connections);
    }
  }

  const queueLabel = runnerLabel(p);
  return { queueChanged: !sameQueue(queueOf(queueLabel, before), queueOf(queueLabel, after)) };
}

/** Mark a job ended without GitHub saying so: it is no longer drawn, and says nothing of how it went. */
async function endUnsaid(p: Platform, row: JobRow): Promise<void> {
  await p.table.put({
    ...row,
    status: "completed",
    conclusion: null,
    ttl: Math.floor((p.now() + ENDED_TTL_MS) / 1000),
  } satisfies JobRow);
}

/**
 * A runner member started again: what its last process was doing is forgotten
 * with that process (relay.ts, `resetMemberProcess`). Its runners are not that
 * process — they ran on through the restart — so what they are running is
 * said again.
 */
export async function replayRunnerJobs(p: Platform, member: MemberRow, connections?: readonly ConnectionRow[]): Promise<void> {
  if (memberKindOf(member.kind) !== "runner") return;
  const events: WireEvent[] = [];
  const latest = new Map<number, JobRow>();
  for (const row of await jobRows(p)) {
    if (row.status !== "in_progress") continue;
    const parsed = parseRunnerName(row.runnerName);
    if (!parsed || parsed.memberId !== member.id) continue;
    const was = latest.get(parsed.index);
    if (!was || (was.startedAt ?? "") < (row.startedAt ?? "")) latest.set(parsed.index, row);
  }
  for (const [index, row] of [...latest].sort(([a], [b]) => a - b)) events.push(startEvent(p, member, index, row));
  await relayEvents(p, member.id, events, connections);
}

// ── The tick ─────────────────────────────────────────────────────────────────

/**
 * Put right what a missed webhook left wrong: a job still drawn as running on
 * a runner GitHub says is idle or gone. GitHub is asked only while some job is
 * thought to be running, and a failure to ask leaves everything as it was.
 *
 * Returns how many jobs it ended.
 */
export async function reconcileRunnerJobs(
  p: Platform,
  connections?: readonly ConnectionRow[],
): Promise<{ ended: number }> {
  const rows = await jobRows(p);
  const running = rows.filter((row) => row.status === "in_progress");
  if (running.length === 0) return { ended: 0 };

  let runners: OrgRunner[];
  try {
    runners = await listOrgRunners(p);
  } catch (error) {
    p.log(`runners: could not read the organization's runners: ${error instanceof Error ? error.message : String(error)}`);
    return { ended: 0 };
  }
  const byName = new Map(runners.map((runner) => [runner.name, runner]));

  let ended = 0;
  for (const row of running) {
    const startedMs = row.startedAt ? Date.parse(row.startedAt) : NaN;
    if (Number.isFinite(startedMs) && p.now() - startedMs < ENDED_UNSAID_AFTER_MS) continue;
    const runner = row.runnerName ? byName.get(row.runnerName) : undefined;
    if (runner && runner.busy && runner.status === "online") continue;
    await endUnsaid(p, row);
    ended += 1;
    const slot = await slotOf(p, row.runnerName);
    if (slot) {
      const idle: WireEvent = { type: "engine-idle", timestamp: iso(p.now()), data: { engineIndex: slot.index - 1, reason: "idle" } };
      await relayEvents(p, slot.member.id, [idle], connections);
    }
  }
  return { ended };
}
