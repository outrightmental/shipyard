import { issueColor, NEUTRAL_COLOR, workColor } from '../shared/issue-colors.js';
import type { JobRef, DashboardState, CylinderState, BroadcastEventData, EventLine, LifecyclePair, IssueCard, PRCard, WorkHold, AccountUsage, UsageWindowReading, ClockTimeRef, ApprovalPress, PullRequestApprovalState, PullRequestApprovalStatus, ActionFailure, DiskSpace } from './types.js';
import { formatBytes, formatClockTime, formatDuration, localizeClockTimes } from '../shared/format.js';
import { freezePillActivity, pillsDark } from '../shared/pill-activity.js';
import { approvalStatusExpired, approveKey, approveRequestMessage, isApprovalOutcome, type ApproveTarget } from '../shared/pill-approval.js';
import { FAILURE_SHOW_MS } from '../shared/failures.js';
import { systemReadingOf } from '../../shared/system.js';
import { WsClient } from './ws-client.js';

export type { DashboardState };

// ── Wire event types (mirrors src/event-emitter.ts) ──────────────────────────

interface DashboardEvent {
  type: string;
  timestamp: string;
  data: Record<string, unknown>;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const BROADCAST_FANFARE_MS = 3000;
const BROADCAST_MAX_ITEMS = 15;

/** A pool of `n` engines with nothing yet heard from any of them. */
export function initCylinders(n: number): CylinderState[] {
  return Array.from({ length: n }, (_, i) => {
    // Cylinders have no color of their own — they adopt the stable color of
    // the issue they are working, and are neutral while idle (issue #236).
    return {
      index: i + 1,
      color: null,
      colorRgb: null,
      status: 'idle' as const,
      idleStatusText: 'idle',
      actionType: null,
      repo: null,
      issueNumber: null,
      prNumber: null,
      issueTitle: null,
      prTitle: null,
      model: null,
      iterationNumber: 0,
      thinkingLines: [],
      actionStartedAt: null,
      nextCycleAtMs: null,
      rateLimitedUntilMs: null,
    };
  });
}

/**
 * When an event happened, from the server's stamp. Lines and cards keep the
 * instant, not a rendering of it, and are drawn in the viewer's time zone
 * (issue #272); a replayed event keeps its own time, not the replay's.
 */
function eventTimeMs(event: DashboardEvent): number {
  const ms = Date.parse(event.timestamp);
  return Number.isFinite(ms) ? ms : Date.now();
}

/** The wall-clock times the server rendered into an event's text, with their instants. */
function clockTimesOf(data: Record<string, unknown>): ClockTimeRef[] {
  const raw = data['clockTimes'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((ref): ref is ClockTimeRef =>
    typeof ref === 'object' && ref !== null &&
    typeof (ref as ClockTimeRef).text === 'string' &&
    typeof (ref as ClockTimeRef).atMs === 'number' && Number.isFinite((ref as ClockTimeRef).atMs));
}

function makeEventLine(text: string, atMs: number, cylinderIdx: number, level: string, color: string | null, repo = ''): EventLine {
  return {
    text,
    cylinderIdx,
    level,
    atMs,
    color,
    ...(repo ? { repo } : {}),
  };
}

function addToStream(state: DashboardState, atMs: number, text: string, cylinderIdx: number, level: string, repo = ''): DashboardState {
  // Log lines are tinted with the stable color of the issue the cylinder is
  // working (if any); everything else stays neutral.
  const color = cylinderIdx >= 0 ? (state.cylinders[cylinderIdx]?.color ?? null) : null;
  const line = makeEventLine(text, atMs, cylinderIdx, level, color, repo);
  const stream = [...state.eventStream, line];
  return {
    ...state,
    eventStream: stream.length > 300 ? stream.slice(stream.length - 300) : stream,
    eventCount: state.eventCount + 1,
  };
}

/** The issue a PR pertains to: its closing/linked issue from the latest
 *  snapshot, else the issue of the cylinder currently working that PR. */
function resolveIssueForPR(state: DashboardState, prNumber: number): number | undefined {
  const pr = state.prCards.get(prNumber);
  const linked = pr?.closingIssueNumbers?.[0] ?? pr?.linkedIssueNumbers?.[0];
  if (linked !== undefined) return linked;
  const cylIdx = state.cylinderByPR.get(prNumber);
  const cyl = cylIdx !== undefined ? state.cylinders[cylIdx] : undefined;
  return cyl?.issueNumber ?? undefined;
}

// ── Pure reducer ──────────────────────────────────────────────────────────────

export function initialState(): DashboardState {
  return {
    connection: 'connecting',
    maxConcurrency: 3,
    cylinders: initCylinders(3),
    issueCards: new Map(),
    prCards: new Map(),
    cylinderByIssue: new Map(),
    cylinderByPR: new Map(),
    lifecycleByRepo: new Map(),
    lastLifecyclePairs: [],
    sessionCountByRepo: new Map(),
    broadcastQueue: [],
    broadcastVisible: [],
    eventStream: [],
    eventCount: 0,
    sessionCount: 0,
    shutdownRequested: false,
    shutdownReason: null,
    appShutdown: false,
    frozenPillActivity: null,
    hold: null,
    usage: null,
    disk: null,
    system: null,
    approvals: new Map(),
    approvalPresses: new Map(),
    failures: new Map(),
    multiProject: false,
    owner: '',
    repo: '',
    title: '',
    brand: 'Shipyard',
    fleet: null,
    notices: [],
    readOnly: false,
  };
}

export function dashboardReducer(state: DashboardState, event: DashboardEvent): DashboardState {
  const atMs = eventTimeMs(event);
  switch (event.type) {
    case 'iteration-start':    return applyIterationStart(state, event.data, atMs);
    case 'action-start':       return applyActionStart(state, event.data, atMs);
    case 'action-complete':    return applyActionComplete(state, event.data, atMs);
    case 'action-error':       return applyActionError(state, event.data, atMs);
    case 'claude-thinking':    return applyClaudeThinking(state, event.data);
    case 'engine-idle':        return applyEngineIdle(state, event.data);
    case 'engine-shutdown':    return applyEngineShutdown(state, event.data, atMs);
    case 'cylinder-cancel':    return applyCylinderCancel(state, event.data, atMs);
    case 'shutdown-requested': {
      const shutdownReason = typeof event.data['reason'] === 'string' ? event.data['reason'] : null;
      const msg = shutdownReason ? `⏹ Shutdown requested — ${shutdownReason}` : '⏹ Shutdown requested — engines will stop after current cycle';
      return addToStream(freezePills({ ...state, shutdownRequested: true, shutdownReason }), atMs, msg, -1, 'warning');
    }
    case 'app-shutdown':       return addToStream(freezePills({ ...state, appShutdown: true }), atMs, '⏹ Shipyard shutdown complete', -1, 'warning');
    case 'snapshot-update':    return applySnapshotUpdate(state, event.data, atMs);
    case 'lifecycle-update': {
      const next = applyLifecycleUpdate(state, event.data);
      return pillsDark(next) ? freezePills(next) : next;
    }
    case 'phase-update':       return addToStream(state, atMs, `📍 Phase: ${event.data['phase'] as string ?? ''}`, -1, 'info');
    case 'log-message':        return addToStream(state, atMs, (event.data['message'] as string) ?? '', -1, (event.data['level'] as string) ?? 'info', (event.data['repo'] as string) || '');
    case 'workflow-approval':  return applyWorkflowApproval(state, event.data, atMs);
    case 'github-rate-limit': {
      const msg = (event.data['message'] as string) || 'rate limited';
      return addToStream(state, atMs, `⚠ GitHub rate limited: ${msg}`, -1, 'warning');
    }
    case 'github-rate-limit-cleared':
      return addToStream(state, atMs, '✓ GitHub rate limit cleared', -1, 'success');
    case 'work-hold':         return applyWorkHold(state, event.data, atMs);
    case 'work-hold-cleared': return applyWorkHoldCleared(state, atMs);
    case 'usage-update':      return applyUsageUpdate(state, event.data);
    case 'disk-space':        return applyDiskSpace(state, event.data, atMs);
    // A fleet member's machine, measured. One that is not a reading leaves the last one standing.
    case 'system-update': {
      const system = systemReadingOf(event.data);
      return system ? { ...state, system } : state;
    }
    // An Approve click relayed to the engine pool, which answers it with
    // `pull-request-approval` events (#276).
    case 'pull-request-approve': return state;
    case 'pull-request-approval': return applyPullRequestApproval(state, event.data, event.timestamp);
    case 'project-removed':    return applyProjectRemoved(state, event.data, atMs);
    case 'broadcast-github-activity':
    case 'broadcast-commit':
    case 'broadcast-pr-update':
    case 'broadcast-ci-status':
    case 'broadcast-review-comment':
    case 'broadcast-issue-update':
      return applyBroadcastEvent(state, event, atMs);
    default:
      return addToStream(state, atMs, `[EVENT] ${event.type}`, -1, 'info');
  }
}

function applyIterationStart(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const engineIndex = typeof data['engineIndex'] === 'number' ? data['engineIndex'] : 0;
  const iterationNumber = typeof data['iterationNumber'] === 'number' ? data['iterationNumber'] : 0;
  const n = typeof data['maxConcurrency'] === 'number' ? data['maxConcurrency'] : state.maxConcurrency;

  let cylinders = state.cylinders;
  let cylinderByIssue = state.cylinderByIssue;
  let cylinderByPR = state.cylinderByPR;

  if (n !== state.maxConcurrency) {
    cylinders = initCylinders(n);
    cylinderByIssue = new Map();
    cylinderByPR = new Map();
  }

  const cyl = cylinders[engineIndex];
  if (cyl) {
    cylinderByIssue = new Map(cylinderByIssue);
    cylinderByPR = new Map(cylinderByPR);
    if (cyl.issueNumber !== null && cylinderByIssue.get(cyl.issueNumber) === engineIndex) {
      cylinderByIssue.delete(cyl.issueNumber);
    }
    if (cyl.prNumber !== null && cylinderByPR.get(cyl.prNumber) === engineIndex) {
      cylinderByPR.delete(cyl.prNumber);
    }
    cylinders = [...cylinders];
    cylinders[engineIndex] = {
      ...cyl,
      iterationNumber,
      status: 'idle',
      color: null,
      colorRgb: null,
      repo: null,
      issueNumber: null,
      prNumber: null,
      issueTitle: null,
      prTitle: null,
      actionType: null,
      idleStatusText: 'idle',
      thinkingLines: [],
      actionStartedAt: null,
      nextCycleAtMs: null,
      rateLimitedUntilMs: null,
    };
  }

  return addToStream(
    { ...state, cylinders, cylinderByIssue, cylinderByPR, maxConcurrency: n },
    atMs,
    `🔄 Engine ${engineIndex + 1} · cycle ${iterationNumber}`,
    engineIndex, 'info'
  );
}

/** The GitHub Actions job an action-start says its cylinder runs, or null when it says none (or nothing whole). */
export function jobRefOf(value: unknown): JobRef | null {
  if (typeof value !== 'object' || value === null) return null;
  const job = value as Record<string, unknown>;
  const id = job['id'];
  const runId = job['runId'];
  if (typeof id !== 'number' || typeof runId !== 'number') return null;
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    id,
    runId,
    title: text(job['title']) || text(job['name']) || 'job',
    workflow: text(job['workflow']),
    name: text(job['name']),
    url: text(job['url']),
    branch: typeof job['branch'] === 'string' && job['branch'] !== '' ? job['branch'] : null,
  };
}

function applyActionStart(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const idx = ((data['actionIndex'] as number) || 1) - 1;
  const issueNumber = (data['issueNumber'] as number | undefined) ?? null;
  const prNumber = (data['pullRequestNumber'] as number | undefined) ?? null;

  let cylinders = state.cylinders;
  let cylinderByIssue = state.cylinderByIssue;
  let cylinderByPR = state.cylinderByPR;
  const cyl = cylinders[idx];
  if (cyl) {
    cylinderByIssue = new Map(cylinderByIssue);
    cylinderByPR = new Map(cylinderByPR);
    if (cyl.issueNumber !== null && cylinderByIssue.get(cyl.issueNumber) === idx) cylinderByIssue.delete(cyl.issueNumber);
    if (cyl.prNumber !== null && cylinderByPR.get(cyl.prNumber) === idx) cylinderByPR.delete(cyl.prNumber);

    if (issueNumber !== null) cylinderByIssue.set(issueNumber, idx);
    if (prNumber !== null) cylinderByPR.set(prNumber, idx);

    // The cylinder adopts the stable color of the issue it's working on —
    // resolved through the PR when the action targets a PR (issue #236) — or
    // of the PR itself when it closes no issue, so a working cylinder is never
    // gray (issue #280).
    const colorIssue = issueNumber ?? (prNumber !== null ? resolveIssueForPR(state, prNumber) : undefined);
    // A runner's job is neither, and takes its run's hue: the jobs of one run share it.
    const job = jobRefOf(data['job']);
    const ic = workColor(colorIssue, prNumber) ?? (job ? issueColor(job.runId) : null);

    cylinders = [...cylinders];
    cylinders[idx] = {
      ...cyl,
      status: 'active',
      color: ic?.hex ?? null,
      colorRgb: ic?.rgb ?? null,
      actionType: (data['type'] as string) ?? null,
      idleStatusText: '',
      repo: (data['repo'] as string) || null,
      issueNumber,
      prNumber,
      issueTitle: typeof data['issueTitle'] === 'string' ? data['issueTitle'] : null,
      prTitle: typeof data['pullRequestTitle'] === 'string' ? data['pullRequestTitle'] : null,
      job,
      model: (data['model'] as string) ?? null,
      thinkingLines: [],
      actionStartedAt: typeof data['startedAt'] === 'number' ? data['startedAt'] : Date.now(),
      nextCycleAtMs: null,
      rateLimitedUntilMs: null,
    };
  }

  const actionDesc = (data['description'] as string) || (data['type'] as string) || 'action';
  // An engine is on this work again, so whatever failed on it last is history
  // — whether it failed on this PR, or on the issue before it had one.
  const failures = withoutFailuresOnWork(state.failures, atMs, (data['repo'] as string) || '', issueNumber, prNumber);
  return addToStream(
    { ...state, cylinders, cylinderByIssue, cylinderByPR, failures },
    atMs,
    `▶ [${data['actionIndex'] as number}/${data['totalActions'] as number}] ${actionDesc}`,
    idx, 'info', (data['repo'] as string) || ''
  );
}

function applyActionComplete(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const idx = ((data['actionIndex'] as number) || 1) - 1;
  let cylinders = state.cylinders;
  const cyl = cylinders[idx];
  if (cyl) {
    cylinders = [...cylinders];
    cylinders[idx] = { ...cyl, status: 'done', thinkingLines: [] };
  }
  // A squash-merge GitHub refused because the base branch moved on (#40)
  // completes without merging anything: the PR is rebased next, not merged.
  const deferred = data['mergeDeferred'] === true;
  const merged = deferred ? state : withMergedPresses(state, cyl);
  // The work went through this time, so whatever failed on it before is
  // answered (#57): its card leaves the inbox and its line on the field stops
  // reading as an error. The event names its work; one from a Shipyard that
  // did not say is known by the engine's, as its start left it. A replay holds
  // only an engine's latest event, so after a reconnect the complete may be all
  // there is to go on.
  const named = 'issueNumber' in data || 'pullRequestNumber' in data;
  const failures = withoutFailuresOnWork(
    merged.failures,
    atMs,
    (data['repo'] as string) || cyl?.repo || '',
    named ? (data['issueNumber'] as number | null | undefined) ?? null : cyl?.issueNumber ?? null,
    named ? (data['pullRequestNumber'] as number | null | undefined) ?? null : cyl?.prNumber ?? null,
  );
  const line = deferred
    ? `↻ action [${data['actionIndex']}/${data['totalActions']}] complete — base branch moved on, rebasing before merge`
    : `✓ action [${data['actionIndex']}/${data['totalActions']}] complete`;
  return addToStream({ ...merged, cylinders, failures }, atMs, line, idx, deferred ? 'info' : 'success', (data['repo'] as string) || '');
}

// How long a failed action is kept (`FAILURE_SHOW_MS`) is shared with the
// work it failed on, which is drawn as an error for as long (#286).
export { FAILURE_SHOW_MS };
/** At most this many failures are kept, newest first to stay. */
const FAILURE_MAX = 24;

/**
 * The key a failed action's work is known by: its project, and the PR it was
 * on — or, for an implementation, which has no PR yet, the issue. Null when
 * the action named neither, and so nothing to point at.
 */
export function failureKey(repo: string, issueNumber: number | null, prNumber: number | null): string | null {
  if (prNumber !== null) return `${repo}#pr-${prNumber}`;
  if (issueNumber !== null) return `${repo}#issue-${issueNumber}`;
  return null;
}

/** `failures` without the ones `over` picks out, and without any too old to show. */
function withoutFailures(
  failures: Map<string, ActionFailure>,
  nowMs: number,
  over: (failure: ActionFailure) => boolean,
): Map<string, ActionFailure> {
  let kept: Map<string, ActionFailure> | null = null;
  for (const [key, failure] of failures) {
    if (!over(failure) && nowMs - failure.atMs < FAILURE_SHOW_MS) continue;
    kept ??= new Map(failures);
    kept.delete(key);
  }
  return kept ?? failures;
}

/**
 * `failures` without any on the work an engine has started on or finished at
 * `nowMs`: the same project, and the same PR or issue — so a failed
 * implementation, known by its issue, is answered by the PR that came of it
 * too. Only a failure from before then is answered: a reconnect replays each
 * engine's latest event, which can be older than a failure this dashboard
 * kept from another engine.
 */
function withoutFailuresOnWork(
  failures: Map<string, ActionFailure>,
  nowMs: number,
  repo: string,
  issueNumber: number | null,
  prNumber: number | null,
): Map<string, ActionFailure> {
  return withoutFailures(failures, nowMs, (failure) =>
    failure.repo === repo && failure.atMs <= nowMs && (
      (prNumber !== null && failure.prNumber === prNumber) ||
      (issueNumber !== null && failure.issueNumber === issueNumber)
    ));
}

/** The first line of an action's error. The rest is a stack trace, which the
 *  event log keeps and an inbox card has no room for. */
function firstLineOf(error: unknown): string {
  const text = typeof error === 'string' ? error : error == null ? '' : String(error);
  return text.split('\n')[0]?.trim() || 'unknown error';
}

function applyActionError(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const idx = ((data['actionIndex'] as number) || 1) - 1;
  let cylinders = state.cylinders;
  let failures = state.failures;
  const cyl = cylinders[idx];
  if (cyl) {
    cylinders = [...cylinders];
    cylinders[idx] = { ...cyl, status: 'error', thinkingLines: [] };
    const repo = cyl.repo ?? ((data['repo'] as string) || '');
    const key = failureKey(repo, cyl.issueNumber, cyl.prNumber);
    if (key !== null) {
      failures = new Map(withoutFailures(failures, atMs, (failure) => failure.key === key));
      failures.set(key, {
        key,
        repo,
        actionType: cyl.actionType ?? 'action',
        issueNumber: cyl.issueNumber,
        prNumber: cyl.prNumber,
        issueTitle: cyl.issueTitle,
        prTitle: cyl.prTitle,
        error: firstLineOf(data['error']),
        atMs,
        engineIndex: idx,
      });
      // Oldest out first: a Map keeps insertion order, and a re-failure was
      // just re-inserted at the end.
      while (failures.size > FAILURE_MAX) failures.delete(failures.keys().next().value!);
    }
  }
  return addToStream({ ...state, cylinders, failures }, atMs, `✗ action [${data['actionIndex']}/${data['totalActions']}] failed: ${data['error'] ?? ''}`, idx, 'error', (data['repo'] as string) || '');
}

function applyClaudeThinking(state: DashboardState, data: Record<string, unknown>): DashboardState {
  const engineIndex = data['engineIndex'] as number;
  const excerpt = (data['excerpt'] as string) ?? '';
  const cyl = state.cylinders[engineIndex];
  if (cyl === undefined) return state;

  const newLines = excerpt.split('\n').filter(l => l.trim().length > 0);
  let thinkingLines = [...(cyl.thinkingLines), ...newLines];
  if (thinkingLines.length > 200) thinkingLines = thinkingLines.slice(-200);

  const cylinders = [...state.cylinders];
  cylinders[engineIndex] = { ...cyl, thinkingLines };
  return { ...state, cylinders };
}

function applyEngineIdle(state: DashboardState, data: Record<string, unknown>): DashboardState {
  const engineIndex = data['engineIndex'] as number;
  const cyl = state.cylinders[engineIndex];
  if (cyl === undefined) return state;

  const cylinderByIssue = new Map(state.cylinderByIssue);
  const cylinderByPR = new Map(state.cylinderByPR);
  if (cyl.issueNumber !== null && cylinderByIssue.get(cyl.issueNumber) === engineIndex) cylinderByIssue.delete(cyl.issueNumber);
  if (cyl.prNumber !== null && cylinderByPR.get(cyl.prNumber) === engineIndex) cylinderByPR.delete(cyl.prNumber);

  const reason = typeof data['reason'] === 'string' ? data['reason'] : '';
  const nextCycleAtMs = typeof data['nextCycleAtMs'] === 'number' ? data['nextCycleAtMs'] : null;
  const rateLimitedUntilMs = typeof data['rateLimitedUntilMs'] === 'number' ? data['rateLimitedUntilMs'] : null;

  const cylinders = [...state.cylinders];
  cylinders[engineIndex] = {
    ...cyl,
    status: 'idle',
    color: null,
    colorRgb: null,
    repo: null,
    issueNumber: null,
    prNumber: null,
    issueTitle: null,
    prTitle: null,
    job: null,
    actionType: null,
    actionStartedAt: null,
    thinkingLines: [],
    idleStatusText: reason || 'idle',
    nextCycleAtMs,
    rateLimitedUntilMs,
  };
  return { ...state, cylinders, cylinderByIssue, cylinderByPR };
}

/** The pills go dark at shutdown (issue #268): freeze each one's activity the
 *  first time it is seen dark, so its status icon stays as it was while the
 *  engines drain — including a pill whose first lifecycle update comes later. */
function freezePills(state: DashboardState): DashboardState {
  return {
    ...state,
    frozenPillActivity: freezePillActivity(state.lastLifecyclePairs, state.cylinders, state.frozenPillActivity),
  };
}

function applyEngineShutdown(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const engineIndex = data['engineIndex'] as number;
  const cyl = state.cylinders[engineIndex];
  let cylinders = state.cylinders;
  if (cyl !== undefined) {
    cylinders = [...cylinders];
    cylinders[engineIndex] = { ...cyl, status: 'shutdown', thinkingLines: [] };
  }
  return addToStream({ ...state, cylinders }, atMs, `⏹ Engine ${(engineIndex ?? 0) + 1} shut down`, engineIndex >= 0 ? engineIndex : -1, 'warning');
}

function applyCylinderCancel(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const engineIndex = typeof data['engineIndex'] === 'number' ? data['engineIndex'] : -1;
  let cylinders = state.cylinders;
  const cyl = engineIndex >= 0 ? cylinders[engineIndex] : undefined;
  if (cyl !== undefined) {
    cylinders = [...cylinders];
    cylinders[engineIndex] = { ...cyl, idleStatusText: 'cancelling…', nextCycleAtMs: null };
  }
  return addToStream({ ...state, cylinders }, atMs, `⊗ Engine ${engineIndex >= 0 ? engineIndex + 1 : '?'} cancel requested`, engineIndex, 'warning');
}

function applySnapshotUpdate(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const issueCards = new Map<number, IssueCard>();
  const prCards = new Map<number, PRCard>();
  const repo = (data['repo'] as string) || '';
  const repoSessionCount = (data['sessionCount'] as number) ?? 0;

  if (Array.isArray(data['issues'])) {
    for (const issue of data['issues'] as IssueCard[]) issueCards.set(issue.number, issue);
  }
  if (Array.isArray(data['pullRequests'])) {
    for (const pr of data['pullRequests'] as PRCard[]) prCards.set(pr.number, pr);
  }

  // Track sessions per project and display the sum, so projects sharing one
  // dashboard don't overwrite each other's session count.
  const sessionCountByRepo = new Map(state.sessionCountByRepo);
  sessionCountByRepo.set(repo, repoSessionCount);
  let sessionCount = 0;
  for (const n of sessionCountByRepo.values()) sessionCount += n;

  const newState = addToStream(
    { ...state, issueCards, prCards, sessionCountByRepo, sessionCount },
    atMs,
    `📊 ${repo ? repo + ' ' : ''}Snapshot: ${data['issueCount'] ?? 0} issues, ${data['prCount'] ?? 0} PRs, ${repoSessionCount} sessions`,
    -1, 'info', repo
  );
  return newState;
}

function applyLifecycleUpdate(state: DashboardState, data: Record<string, unknown>): DashboardState {
  const repo = (data['repo'] as string) || '';
  const incoming = Array.isArray(data['pairs']) ? (data['pairs'] as LifecyclePair[]) : [];
  // Work in a repository no fleet member is assigned says so on every pair
  // (the platform reads such a repository itself, src/platform/tick.ts).
  const unassigned = data['unassigned'] === true;
  // Tag every pair with its project so the pill can build the right GitHub URL
  // and (in multi-project mode) show which repo it belongs to.
  const pairs = repo || unassigned
    ? incoming.map((p) => ({ ...p, ...(repo ? { repo } : {}), ...(unassigned ? { unassigned: true } : {}) }))
    : incoming;

  // Replace only this project's slice; keep the others intact, then flatten in a
  // stable project order so multiple projects coexist in one lifecycle pane.
  const lifecycleByRepo = new Map(state.lifecycleByRepo);
  lifecycleByRepo.set(repo, pairs);
  const lastLifecyclePairs: LifecyclePair[] = [];
  for (const slice of lifecycleByRepo.values()) lastLifecyclePairs.push(...slice);

  return {
    ...state,
    lifecycleByRepo,
    lastLifecyclePairs,
    approvalPresses: pressesStillListed(state.approvalPresses, repo, pairs),
    failures: failuresStillListed(state.failures, repo, pairs),
  };
}

/**
 * A repository is no longer this pool's: Shipyard assigned it elsewhere, or
 * stopped subscribing to it. Its work leaves the field with it, and so does
 * what was being followed about that work.
 */
function applyProjectRemoved(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const repo = (data['repo'] as string) || '';
  if (!state.lifecycleByRepo.has(repo) && !state.sessionCountByRepo.has(repo)) return state;
  const lifecycleByRepo = new Map(state.lifecycleByRepo);
  lifecycleByRepo.delete(repo);
  const lastLifecyclePairs: LifecyclePair[] = [];
  for (const slice of lifecycleByRepo.values()) lastLifecyclePairs.push(...slice);
  const sessionCountByRepo = new Map(state.sessionCountByRepo);
  sessionCountByRepo.delete(repo);
  let sessionCount = 0;
  for (const n of sessionCountByRepo.values()) sessionCount += n;
  return addToStream(
    {
      ...state,
      lifecycleByRepo,
      lastLifecyclePairs,
      sessionCountByRepo,
      sessionCount,
      approvalPresses: pressesStillListed(state.approvalPresses, repo, []),
      failures: failuresStillListed(state.failures, repo, []),
    },
    atMs,
    `${repo} is no longer assigned here`,
    -1, 'info', repo,
  );
}

/** The failures left once a project's lifecycle no longer lists their work —
 *  merged, closed, or taken out of the queue by hand — since nothing is going
 *  to retry it, and there is nothing left for a person to look at. */
function failuresStillListed(
  failures: Map<string, ActionFailure>,
  repo: string,
  pairs: readonly LifecyclePair[],
): Map<string, ActionFailure> {
  let kept: Map<string, ActionFailure> | null = null;
  for (const [key, failure] of failures) {
    if (failure.repo !== repo) continue;
    const listed = pairs.some((pair) =>
      failure.prNumber !== null
        ? pair.pr?.number === failure.prNumber
        : pair.issue?.number === failure.issueNumber);
    if (listed) continue;
    kept ??= new Map(failures);
    kept.delete(key);
  }
  return kept ?? failures;
}

/** Action-type label for the feed — specific enough that types are
 *  distinguishable by text alone (new issue vs update, PR opened vs closed). */
function broadcastLabel(type: string, category: string, data: Record<string, unknown>): string {
  const action = typeof data['action'] === 'string' ? data['action'] : '';
  const itemState = typeof data['state'] === 'string' ? data['state'] : '';
  if (category === 'issue') {
    if (action === 'opened') return 'NEW ISSUE';
    if (itemState === 'closed') return 'ISSUE CLOSED';
    return 'ISSUE UPDATE';
  }
  if (category === 'pr') {
    if (action === 'opened') return 'PR OPENED';
    if (itemState === 'merged') return 'PR MERGED';
    if (itemState === 'closed') return 'PR CLOSED';
    return 'PR UPDATE';
  }
  return type.replace('broadcast-', '').replace(/-/g, ' ').toUpperCase();
}

function applyBroadcastEvent(state: DashboardState, event: DashboardEvent, atMs: number): DashboardState {
  const data = event.data;
  const category =
    event.type === 'broadcast-ci-status' ? 'ci' :
    event.type === 'broadcast-commit' ? 'commit' :
    event.type === 'broadcast-pr-update' ? 'pr' :
    event.type === 'broadcast-issue-update' ? 'issue' : 'info';

  const label = broadcastLabel(event.type, category, data);
  const workerIndex = (data['workerIndex'] as number | undefined);

  const prNumber = data['prNumber'] as number | undefined;
  // Everything pertaining to an issue carries the issue's stable color: use
  // the event's own issue, else resolve the issue its PR closes (issue #236).
  const issueNumber =
    (data['issueNumber'] as number | undefined) ??
    (prNumber !== undefined ? resolveIssueForPR(state, prNumber) : undefined);
  const color = issueNumber !== undefined ? issueColor(issueNumber).hex : NEUTRAL_COLOR;
  const commitHash = data['hash'] as string | undefined;
  const repo = (data['repo'] as string) || '';
  const item: BroadcastEventData = {
    id: `${Date.now()}-${Math.random()}`,
    category,
    label,
    stateBefore: (data['stateBefore'] as string) || (data['content'] as string) || '',
    changeHow: (data['changeHow'] as string) || '',
    stateAfter: (data['stateAfter'] as string) || '',
    excellence: (data['excellence'] as string) || '',
    ...(workerIndex !== undefined ? { workerIndex } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(commitHash !== undefined ? { commitHash } : {}),
    ...(repo ? { repo } : {}),
    atMs,
    color,
  };

  return { ...state, broadcastQueue: [...state.broadcastQueue, item] };
}

/**
 * A hold has parked the whole pool. Kept as one piece of global state rather
 * than inferred from the cylinders: every engine reports itself idle during a
 * hold, which is indistinguishable from an idle run with nothing to do.
 */
function applyWorkHold(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const untilMs = typeof data['untilMs'] === 'number' ? data['untilMs'] : 0;
  const reason = typeof data['reason'] === 'string' ? data['reason'] : 'a shared limit';
  const kind = typeof data['kind'] === 'string' ? data['kind'] : 'hold';
  if (untilMs <= atMs) return state;
  const hold: WorkHold = { kind, reason, untilMs };
  // A replayed cache event re-states the hold the browser already shows; don't
  // log it twice.
  if (state.hold?.untilMs === untilMs && state.hold.kind === kind) return state;
  return addToStream(
    { ...state, hold },
    atMs,
    `⏸ Waiting ${formatDuration(untilMs - atMs)} until ${formatClockTime(untilMs)} for ${reason}`,
    -1, 'warning',
  );
}

function applyWorkHoldCleared(state: DashboardState, atMs: number): DashboardState {
  if (state.hold === null) return state;
  return addToStream({ ...state, hold: null }, atMs, '▶ Done waiting — resuming work', -1, 'success');
}

/** A fresh free-space reading replaces the last. The log says so only when the
 *  disk turns short or recovers: a reading arrives on every upkeep pass. */
function applyDiskSpace(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const freeBytes = finiteOrNull(data['freeBytes']);
  const minFreeBytes = finiteOrNull(data['minFreeBytes']);
  if (freeBytes === null || minFreeBytes === null) return state;
  const disk: DiskSpace = {
    path: typeof data['path'] === 'string' ? data['path'] : '',
    freeBytes,
    minFreeBytes,
    low: data['low'] === true,
    atMs,
  };
  const next = { ...state, disk };
  const wasLow = state.disk?.low === true;
  if (disk.low && !wasLow) {
    return addToStream(next, atMs, `⏸ Disk almost full: ${formatBytes(freeBytes)} free for checkouts — no new work starts until there is room`, -1, 'warning');
  }
  if (!disk.low && wasLow) {
    return addToStream(next, atMs, `▶ ${formatBytes(freeBytes)} free for checkouts again — resuming work`, -1, 'success');
  }
  return next;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Every window a reading carried, or null when it carried none that can be read. */
function usageWindowsOf(value: unknown): Record<string, UsageWindowReading> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const windows: Record<string, UsageWindowReading> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const usedPercent = finiteOrNull((entry as Record<string, unknown>)['usedPercent']);
    if (usedPercent === null) continue;
    windows[key] = { usedPercent, resetsAtMs: finiteOrNull((entry as Record<string, unknown>)['resetsAtMs']) };
  }
  return Object.keys(windows).length > 0 ? windows : null;
}

/** A fresh usage reading replaces the last one. Arrives every minute, so it
 *  only moves the header gauge — it would just be noise in the event log. */
function applyUsageUpdate(state: DashboardState, data: Record<string, unknown>): DashboardState {
  const window = data['window'] === 'five_hour' || data['window'] === 'seven_day' ? data['window'] : null;
  // A number without the window it is of says nothing the gauge can show.
  const usedPercent = window !== null ? finiteOrNull(data['usedPercent']) : null;
  let status: AccountUsage['status'] =
    data['status'] === 'ok' || data['status'] === 'unconfigured' ? data['status'] : 'unavailable';
  // "ok" without a number to show is not a reading the gauge can trust.
  if (status === 'ok' && usedPercent === null) status = 'unavailable';
  // A failed read may carry the last good numbers, so the gauge holds them.
  const heldFromMs = status === 'unavailable' && usedPercent !== null ? finiteOrNull(data['heldFromMs']) : null;
  const hasNumbers = status === 'ok' || heldFromMs !== null;
  // Only a live reading says what every window stands at.
  const windows = status === 'ok' ? usageWindowsOf(data['windows']) : null;
  const usage: AccountUsage = {
    status,
    window: hasNumbers ? window : null,
    usedPercent: hasNumbers ? usedPercent : null,
    resetsAtMs: hasNumbers ? finiteOrNull(data['resetsAtMs']) : null,
    fetchedAtMs: finiteOrNull(data['fetchedAtMs']) ?? Date.now(),
    ...(windows !== null ? { windows } : {}),
    // A reason can name a time ("the Claude CLI login expired at …"), rendered
    // in the server's zone; the gauge's tooltip shows it in the viewer's.
    reason: localizeClockTimes(typeof data['reason'] === 'string' ? data['reason'] : '', clockTimesOf(data)),
    ...(heldFromMs !== null ? { heldFromMs } : {}),
  };
  return { ...state, usage };
}

const APPROVAL_STATES: readonly PullRequestApprovalState[] = ['loading', 'waiting', 'approved', 'refused', 'failed'];

/**
 * Shipyard's latest word on a PR's dashboard approval (#276) replaces the last.
 * The time it arrived is what the pill compares its own click with, so its
 * Queued gives way only to an answer that came after the press. Outcomes too
 * old to show are dropped on the way, so a stale refusal never comes back —
 * nor does one the server replays when the socket reconnects: the same event
 * again (same server stamp) is not a new answer, and keeps the time it first
 * arrived. The answer to this dashboard's own press is never dropped (#278):
 * the pill goes on saying how its press ended.
 */
function applyPullRequestApproval(state: DashboardState, data: Record<string, unknown>, emittedAt: string): DashboardState {
  const pullRequestNumber = data['pullRequestNumber'];
  const approvalState = data['state'];
  if (typeof pullRequestNumber !== 'number' || !APPROVAL_STATES.includes(approvalState as PullRequestApprovalState)) {
    return state;
  }
  const receivedAtMs = Date.now();
  const repo = typeof data['repo'] === 'string' ? data['repo'] : '';
  const key = approveKey({ repo, pullRequestNumber });
  const status: PullRequestApprovalStatus = {
    repo,
    pullRequestNumber,
    requestedAt: typeof data['requestedAt'] === 'string' ? data['requestedAt'] : '',
    state: approvalState as PullRequestApprovalState,
    ...(typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
    ...(typeof data['checksPending'] === 'boolean' ? { checksPending: data['checksPending'] } : {}),
    ...(typeof data['alreadyApproved'] === 'boolean' ? { alreadyApproved: data['alreadyApproved'] } : {}),
    emittedAt,
    receivedAtMs,
  };
  const previous = state.approvals.get(key);
  if (previous !== undefined && sameApprovalEvent(previous, status)) return state;
  const approvals = new Map<string, PullRequestApprovalStatus>();
  for (const [key, existing] of state.approvals) {
    if (!approvalStatusExpired(existing, receivedAtMs) || state.approvalPresses.has(key)) approvals.set(key, existing);
  }
  approvals.set(key, status);
  return { ...state, approvals };
}

/**
 * After a reconnect's bootstrap rebuilt the state from the server's replay,
 * the approval statuses this page already had keep the time they first
 * arrived (#276): to the pill they are old answers, not new ones. How a press
 * of this dashboard's ended stays even once the server no longer replays it
 * (#278). An approval the server last said was under way and no longer
 * replays is not under way any more — Shipyard restarted, or it ended while the
 * page was away and its outcome has aged out — so it is dropped: the press
 * reads unanswered and is sent again, rather than read Queued for good on an
 * answer nothing will ever follow.
 */
function keepArrivalTimes(
  approvals: Map<string, PullRequestApprovalStatus>,
  previous: Map<string, PullRequestApprovalStatus>,
  presses: ReadonlyMap<string, ApprovalPress>,
): Map<string, PullRequestApprovalStatus> {
  const nowMs = Date.now();
  const kept = new Map<string, PullRequestApprovalStatus>();
  for (const [key, status] of approvals) {
    const earlier = previous.get(key);
    const merged = earlier !== undefined && sameApprovalEvent(earlier, status) ? earlier : status;
    if (!approvalStatusExpired(merged, nowMs) || presses.has(key)) kept.set(key, merged);
  }
  for (const [key, status] of previous) {
    if (!kept.has(key) && presses.has(key) && isApprovalOutcome(status.state)) kept.set(key, status);
  }
  return kept;
}

/**
 * Record a press of a pill's Approve button (#278), sent to Shipyard or not. It
 * replaces any earlier press of that PR's, and stays until the PR leaves the
 * lifecycle, so the pill follows it whichever element draws the pill.
 */
export function recordApprovalPress(
  state: DashboardState,
  target: ApproveTarget,
  sent: boolean,
  atMs: number,
): DashboardState {
  const approvalPresses = new Map(state.approvalPresses);
  approvalPresses.set(approveKey(target), { repo: target.repo, pullRequestNumber: target.pullRequestNumber, atMs, sent });
  return { ...state, approvalPresses };
}

/**
 * The presses of this dashboard's that Shipyard has not answered (#278): made
 * while the connection was down, or sent and lost with it. The store sends
 * them again on reconnecting — Shipyard answers a repeat the way it did the
 * first, so a press is never left waiting on an answer that is not coming.
 */
export function unansweredApprovalPresses(state: DashboardState): ApprovalPress[] {
  const unanswered: ApprovalPress[] = [];
  for (const press of state.approvalPresses.values()) {
    if (press.merged) continue;
    const answered = [...state.approvals.values()].some((status) =>
      pressIsFor(press, status.repo, status.pullRequestNumber) && status.receivedAtMs >= press.atMs);
    if (!answered) unanswered.push(press);
  }
  return unanswered;
}

/** Mark presses as sent (again) at `atMs`. */
export function markApprovalPressesSent(
  state: DashboardState,
  presses: readonly ApprovalPress[],
  atMs: number,
): DashboardState {
  if (presses.length === 0) return state;
  const approvalPresses = new Map(state.approvalPresses);
  for (const press of presses) {
    const key = approveKey(press);
    const current = approvalPresses.get(key);
    if (current !== undefined) approvalPresses.set(key, { ...current, sent: true, sentAtMs: atMs });
  }
  return { ...state, approvalPresses };
}

function pressIsFor(press: ApprovalPress, repo: string | null, pullRequestNumber: number): boolean {
  return press.pullRequestNumber === pullRequestNumber && (press.repo === '' || !repo || press.repo === repo);
}

/** A cylinder's action just completed: a squash-merge has done what a press
 *  of Approve on its PR asked for (#278), so the pill reads Merged until the
 *  lifecycle shows the PR closed. */
function withMergedPresses(state: DashboardState, cyl: CylinderState | undefined): DashboardState {
  if (!cyl || cyl.actionType !== 'squash-merge' || cyl.prNumber === null) return state;
  let approvalPresses: Map<string, ApprovalPress> | null = null;
  for (const [key, press] of state.approvalPresses) {
    if (press.merged || !pressIsFor(press, cyl.repo, cyl.prNumber)) continue;
    approvalPresses ??= new Map(state.approvalPresses);
    approvalPresses.set(key, { ...press, merged: true });
  }
  return approvalPresses ? { ...state, approvalPresses } : state;
}

/** The presses left once a project's lifecycle no longer lists their PRs —
 *  merged and gone, or closed — so they never pile up over a long run. */
function pressesStillListed(
  presses: Map<string, ApprovalPress>,
  repo: string,
  pairs: readonly LifecyclePair[],
): Map<string, ApprovalPress> {
  let kept: Map<string, ApprovalPress> | null = null;
  for (const [key, press] of presses) {
    if (press.repo !== repo || pairs.some((pair) => pair.pr?.number === press.pullRequestNumber)) continue;
    kept ??= new Map(presses);
    kept.delete(key);
  }
  return kept ?? presses;
}

/** Whether two statuses come from the one `pull-request-approval` event. */
function sameApprovalEvent(a: PullRequestApprovalStatus, b: PullRequestApprovalStatus): boolean {
  return a.emittedAt === b.emittedAt && a.requestedAt === b.requestedAt && a.state === b.state &&
    a.reason === b.reason && a.checksPending === b.checksPending && a.alreadyApproved === b.alreadyApproved;
}

function applyWorkflowApproval(state: DashboardState, data: Record<string, unknown>, atMs: number): DashboardState {
  const runName = (data['runName'] as string) || 'unknown';
  const runIdVal = data['runId'] as string | undefined;
  const item: BroadcastEventData = {
    id: `${Date.now()}-${Math.random()}`,
    category: 'ci',
    label: 'WORKFLOW',
    stateBefore: `Workflow "${runName}" was awaiting approval`,
    changeHow: 'Shipyard automatically approved the workflow run',
    stateAfter: `✅ Workflow "${runName}" approved and queued`,
    excellence: 'CI pipeline unblocked — automated approval keeps development flowing',
    ...(runIdVal !== undefined ? { runId: runIdVal } : {}),
    atMs,
    color: NEUTRAL_COLOR,
  };
  return { ...state, broadcastQueue: [...state.broadcastQueue, item] };
}

/**
 * The state a dashboard is brought up to date with from a replay cache: a
 * fresh state with `cachedEvents` applied in order, on top of what must
 * outlive a rebuild from `previous`.
 *
 * This dashboard's own Approve presses do (#278), so a reconnect never makes
 * one look as if it never happened. So do the failures it heard of: a replay
 * holds only each engine's latest event, and by then the failed one has gone
 * idle. And each approval's status keeps the time it first arrived, so a
 * replayed answer is not taken for a new one (#276).
 *
 * `prepare` sets what the cache does not say before the events are applied:
 * the dashboard's title, the size of its pool.
 */
export function replayState(
  previous: DashboardState,
  cachedEvents: readonly DashboardEvent[],
  prepare?: (state: DashboardState) => void,
): DashboardState {
  let state = initialState();
  // The connection is the socket's to say, not the replay's: a rebuild that
  // reset it would leave the indicator stuck on "Connecting…".
  state.connection = previous.connection;
  state.approvalPresses = previous.approvalPresses;
  state.failures = previous.failures;
  prepare?.(state);
  for (const event of cachedEvents) state = dashboardReducer(state, event);
  return { ...state, approvals: keepArrivalTimes(state.approvals, previous.approvals, state.approvalPresses) };
}

// ── Store class ───────────────────────────────────────────────────────────────

type Listener = (state: DashboardState) => void;

/** What makes one event the same event when it arrives a second time: its
 *  type, the server's stamp on it, and everything it says. */
function eventIdentity(event: DashboardEvent): string {
  return `${event.type}|${event.timestamp}|${JSON.stringify(event.data)}`;
}

export class DashboardStore {
  private _state: DashboardState;
  private _listeners: Set<Listener> = new Set();
  private _broadcastProcessing = false;
  private _wsClient: WsClient | null = null;
  private _notifyTimer: ReturnType<typeof setInterval> | null = null;
  /** The events the last bootstrap already applied, by `eventIdentity`. The
   *  server replays the same cache again down the socket when it opens, and
   *  each of those is taken off here instead of being applied a second time. */
  private _bootstrapped = new Set<string>();

  constructor() {
    this._state = initialState();
    this._notifyTimer = setInterval(() => this._notify(), 1000);
  }

  disconnect(): void {
    if (this._notifyTimer !== null) {
      clearInterval(this._notifyTimer);
      this._notifyTimer = null;
    }
    this._wsClient?.close();
    this._wsClient = null;
  }

  getState(): DashboardState { return this._state; }

  subscribe(listener: Listener): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  private _notify() {
    for (const l of this._listeners) l(this._state);
  }

  private _setState(state: DashboardState) {
    this._state = state;
    this._notify();
  }

  applyEvent(event: DashboardEvent) {
    // The socket opens by replaying the cache the bootstrap was built from.
    // The state can take an event twice, but the event log cannot: every
    // replayed line was written out again under the one already there.
    if (this._bootstrapped.size > 0 && this._bootstrapped.delete(eventIdentity(event))) return;
    this._setState(dashboardReducer(this._state, event));
    this._drainBroadcastQueue();
  }

  private _drainBroadcastQueue() {
    if (this._broadcastProcessing) return;
    if (this._state.broadcastQueue.length === 0) return;
    this._broadcastProcessing = true;

    const [head, ...rest] = this._state.broadcastQueue;
    const visible = [head!, ...this._state.broadcastVisible].slice(0, BROADCAST_MAX_ITEMS);
    this._setState({ ...this._state, broadcastQueue: rest, broadcastVisible: visible });

    setTimeout(() => {
      this._broadcastProcessing = false;
      this._drainBroadcastQueue();
    }, BROADCAST_FANFARE_MS);
  }

  async bootstrap(): Promise<void> {
    try {
      const res = await fetch('/api/state');
      const data = await res.json() as {
        owner?: string;
        repo?: string;
        dashboardTitle?: string;
        maxConcurrency?: number;
        multiProject?: boolean;
        projects?: string[];
        readOnly?: boolean;
        brand?: string;
        cachedEvents?: DashboardEvent[];
      };

      const cachedEvents = data.cachedEvents ?? [];
      const state = replayState(this._state, cachedEvents, (fresh) => {
        fresh.owner = data.owner ?? '';
        fresh.repo = data.repo ?? '';
        fresh.title = data.dashboardTitle ?? data.repo ?? '';
        fresh.multiProject = data.multiProject ?? false;
        // A fleet member's own screen: it shows, and takes no decisions.
        fresh.readOnly = data.readOnly === true;
        fresh.brand = data.brand || 'Shipyard';
        if (typeof data.maxConcurrency === 'number') {
          fresh.maxConcurrency = data.maxConcurrency;
          fresh.cylinders = initCylinders(data.maxConcurrency);
        }
      });
      this._bootstrapped = new Set(cachedEvents.map(eventIdentity));
      this._setState(state);
    } catch (err) {
      console.error('[DashboardStore] bootstrap failed:', err);
    }
  }

  /**
   * Ask Shipyard to approve a review-gated PR and squash-merge it (#274), and
   * record the press so its pill follows it at once (#278). Returns false when
   * there is no live connection to send the request on: the press is sent
   * when the connection comes back.
   */
  approvePullRequest(target: ApproveTarget): boolean {
    // A fleet member's own screen takes no decisions: its button cannot be
    // pressed, and a press that reached here anyway is not sent.
    if (this._state.readOnly) return false;
    const sent = this._wsClient?.send(approveRequestMessage(target)) ?? false;
    this._setState(recordApprovalPress(this._state, target, sent, Date.now()));
    return sent;
  }

  /** Send each press Shipyard has not answered, now the connection is back (#278). */
  private _resendUnansweredPresses(): void {
    const sent = unansweredApprovalPresses(this._state)
      .filter((press) => this._wsClient?.send(approveRequestMessage(press)) ?? false);
    this._setState(markApprovalPressesSent(this._state, sent, Date.now()));
  }

  connectLive(wsUrl?: string): void {
    const url = wsUrl ?? `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/ws`;
    const client = new WsClient(
      url,
      (event) => {
        if (event.type === 'css-reload') {
          const link = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
          if (link) {
            const url = new URL(link.href, location.href);
            url.searchParams.set('v', String(Date.now()));
            link.href = url.pathname + url.search;
          }
          return;
        }
        this.applyEvent(event);
      },
      async () => {
        await this.bootstrap();
      },
      (connected) => {
        this._setState({ ...this._state, connection: connected ? 'connected' : 'disconnected' });
        if (connected) this._resendUnansweredPresses();
      }
    );
    this._wsClient = client;
    client.connect();
  }
}
