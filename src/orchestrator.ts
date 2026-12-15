import type {
  AgentSession,
  AgentSessionPhase,
  HaltReason,
  Issue,
  OrchestratorAction,
  OrchestratorPlan,
  PullRequest,
  RepositorySnapshot,
} from "./types.js";

/**
 * How long a PR's checks may run before the still-unfinished ones are treated
 * as stalled (and their workflow runs cancelled), unless the repository sets
 * its own `checks_timeout_minutes`. Generous on purpose: a suite that runs for
 * twenty minutes is working, not stuck, and GitHub already ends any job that
 * outlasts its own `timeout-minutes`. This catches only what nothing else
 * does, such as a job with no timeout of its own or a check that never reports.
 */
export const DEFAULT_CHECKS_TIMEOUT_MINUTES = 60;
export const DEFAULT_CHECKS_TIMEOUT_MS = DEFAULT_CHECKS_TIMEOUT_MINUTES * 60 * 1000;

/**
 * Configuration for Human-in-the-Loop project mode.
 * When provided to `buildPlan`, Shipyard filters issues by project status,
 * skips issues labelled "manual", never auto-merges, and instead requests
 * human review after self-review passes.
 */
export interface ProjectModeConfig {
  projectNumber: number;
  /** GitHub login(s) to request review from when work is ready. */
  reviewers: string[];
}

/**
 * The most agent runs Shipyard spends on one piece of work (an issue and its
 * PR) before it stops and waits for a person. An agent run is one Claude
 * session: implementing, self-reviewing, fixing checks or resolving conflicts.
 * A piece of work that has not finished in this many runs is not going to
 * finish by running more: mailbot#116 ran past 2,500, a minute apart, each one
 * looking at the same red check that only a person could clear.
 */
export const MAX_AGENT_RUNS = 100;

const AGENT_RUN_PHASES: ReadonlySet<AgentSessionPhase> = new Set([
  "implementation",
  "self-review",
  "address-failing-checks",
  "resolve-conflicts",
]);

/** The latest `halted` session among `sessions`, if any. */
function latestHalt(sessions: readonly AgentSession[]): AgentSession | undefined {
  return getLatestCompletedSession(sessions.filter((session) => session.phase === "halted"));
}

/**
 * Agent runs among `sessions` since the latest halt, or all of them when the
 * work was never halted: resuming a halted piece of work gives it a fresh
 * `MAX_AGENT_RUNS`. Failed runs count too: a run that fails every time burns
 * as much as one that succeeds.
 */
export function countAgentRuns(sessions: readonly AgentSession[]): number {
  const halt = latestHalt(sessions);
  const since = halt ? Date.parse(halt.updatedAt) : Number.NEGATIVE_INFINITY;
  return sessions.filter(
    (session) =>
      AGENT_RUN_PHASES.has(session.phase) &&
      session.status !== "in_progress" &&
      Date.parse(session.createdAt) > since,
  ).length;
}

/**
 * Whether a person has answered a halted PR: commented on it since the halt,
 * or pushed to its branch.
 */
function pullRequestResumed(pullRequest: PullRequest, halt: AgentSession): boolean {
  if (pullRequest.hasNewCommentsSinceLastRead) return true;
  const haltedAt = halt.result?.pullRequestHeadSha;
  return haltedAt !== undefined && haltedAt !== pullRequest.headSha;
}

/**
 * Whether a person has touched a halted issue since the halt: commented on it,
 * edited or relabelled it. Shipyard's own comment on the halt is posted before
 * the halt is recorded, so it never counts.
 */
function issueResumed(issue: Issue, halt: AgentSession): boolean {
  return Date.parse(issue.updatedAt) > Date.parse(halt.updatedAt);
}

/** Where a halted piece of work stands, for the dashboard. */
export interface HaltState {
  reason: HaltReason;
  agentRuns: number;
  /** ISO time Shipyard halted it. */
  haltedAt: string;
}

function haltStateOf(halt: AgentSession): HaltState {
  return {
    reason: halt.result?.haltReason ?? "run-limit",
    agentRuns: halt.result?.agentRuns ?? 0,
    haltedAt: halt.updatedAt,
  };
}

/**
 * Whether an open PR is halted (see the `halted` phase): Shipyard stopped
 * working it and plans nothing for it until a person comments on it or pushes
 * to its branch. The dashboard draws it as an error that needs a person.
 *
 * Mirrors the halt rule in `planPullRequestAction`. A `manual` PR is a
 * person's already, so it is never reported halted.
 */
export function pullRequestHalt(
  pullRequest: PullRequest,
  snapshot: Pick<RepositorySnapshot, "agentSessions">,
): HaltState | undefined {
  if (pullRequest.state !== "open" || isManualPullRequest(pullRequest)) return undefined;
  const sessions = getRelevantSessions(
    snapshot.agentSessions,
    pullRequest.linkedIssueNumbers,
    pullRequest.number,
  );
  if (sessions.some(isActiveSession)) return undefined;
  const latest = getLatestCompletedSession(sessions);
  if (latest?.phase !== "halted" || pullRequestResumed(pullRequest, latest)) return undefined;
  return haltStateOf(latest);
}

/**
 * Whether an open issue with no PR is halted, the way `pullRequestHalt` says
 * it of a PR. A person resumes it by commenting on, editing or relabelling it.
 */
export function issueHalt(
  issue: Issue,
  snapshot: Pick<RepositorySnapshot, "agentSessions">,
): HaltState | undefined {
  if (issue.state !== "open") return undefined;
  const sessions = snapshot.agentSessions.filter((session) => session.issueNumber === issue.number);
  if (sessions.some(isActiveSession)) return undefined;
  const latest = getLatestCompletedSession(sessions);
  if (latest?.phase !== "halted" || issueResumed(issue, latest)) return undefined;
  return haltStateOf(latest);
}

const BLOCKED_BY_PATTERN = /\b(?:blocked by|depends on)\s*:?\s*#(\d+)\b/gi;
const BLOCKS_PATTERN = /\bblocks\s*:?\s*#(\d+)\b/gi;
const CLOSING_ISSUE_KEYWORDS = ["close[sd]?", "fix(?:e[sd]?|es)?", "resolve[sd]?"] as const;
const LINKED_ISSUE_KEYWORDS = [...CLOSING_ISSUE_KEYWORDS, "implement(?:s|ed)?", "for"] as const;
const CLOSING_ISSUE_KEYWORD_PATTERN = String.raw`(?:${CLOSING_ISSUE_KEYWORDS.join("|")})`;
const LINKED_ISSUE_KEYWORD_PATTERN = String.raw`(?:${LINKED_ISSUE_KEYWORDS.join("|")})`;
const CLOSING_ISSUE_PATTERN = new RegExp(
  String.raw`\b${CLOSING_ISSUE_KEYWORD_PATTERN}\s*:?\s*#(\d+)\b`,
  "gi",
);
const LINKED_ISSUE_PATTERN = new RegExp(
  String.raw`\b${LINKED_ISSUE_KEYWORD_PATTERN}\s*:?\s*#(\d+)\b`,
  "gi",
);

const ACTIVE_STATUSES = new Set(["in_progress"]);
const PROJECT_START_STATUSES = new Set(["ready", "in progress", "in_progress"]);

/** The label that opts an issue or PR out of automated work. */
const MANUAL_LABEL = "manual";

/** The label that opts an issue into focus mode work. */
export const FOCUS_LABEL = "focus";

/**
 * The label that opts an issue into the implement-then-wait-for-review
 * workflow: Shipyard implements it, self-reviews, and fixes CI exactly as
 * usual, but after the clean self-review it requests human review instead
 * of squash-merging — the final PR is always left for a human
 * (outrightmental.com#409). Works in every mode; in project mode it is
 * redundant (project mode already never auto-merges).
 */
export const REVIEW_LABEL = "review";

/**
 * PRs labelled "manual" are never worked on automatically: no self-review,
 * no merge, no conflict resolution. They sit parked, exactly like an issue
 * labelled "manual" is never picked up.
 */
function isManualPullRequest(pullRequest: PullRequest): boolean {
  return pullRequest.labels.includes(MANUAL_LABEL);
}

/**
 * Tells whether a PR is review-gated: it advances an open `review`-labelled
 * issue or carries the label itself (the label is copied onto the PR at
 * creation so the gate survives even if the issue is closed or relabelled
 * mid-flight).
 */
function reviewGate(issues: readonly Issue[]): (pullRequest: PullRequest) => boolean {
  const reviewIssueNumbers = new Set(
    issues
      .filter((issue) => issue.state === "open" && issue.labels.includes(REVIEW_LABEL))
      .map((issue) => issue.number),
  );
  return (pullRequest) =>
    pullRequest.labels.includes(REVIEW_LABEL) ||
    pullRequest.linkedIssueNumbers.some((issueNumber) => reviewIssueNumbers.has(issueNumber));
}

function uniqueSorted(values: Iterable<number>): number[] {
  return [...new Set(values)].sort((left, right) => left - right);
}

function sortByCreatedAt<T extends { createdAt: string; number: number }>(items: T[]): T[] {
  return [...items].sort((left, right) => {
    const timeDifference = Date.parse(left.createdAt) - Date.parse(right.createdAt);
    return timeDifference === 0 ? left.number - right.number : timeDifference;
  });
}

/**
 * Lower number = higher priority. Bugs (GitHub issue Type === "Bug",
 * case-insensitively) jump ahead of every other type so an unblocked open
 * bug is always picked before any feature/task work.
 */
function issuePriority(issue: Issue): number {
  if (issue.type?.toLowerCase() === "bug") {
    return 0;
  }
  return 1;
}

function appendMatches(target: Set<number>, source: string, pattern: RegExp): void {
  for (const match of source.matchAll(pattern)) {
    const capturedIssueNumber = match[1];
    if (!capturedIssueNumber) continue;
    const issueNumber = Number.parseInt(capturedIssueNumber, 10);
    if (!Number.isNaN(issueNumber)) {
      target.add(issueNumber);
    }
  }
}

/**
 * Remove text that is not a statement by the issue author about this
 * issue: HTML comments, fenced code, collapsed <details> sections, inline
 * code, and Markdown blockquotes (pasted emails, quoted replies/issues).
 * Relationship phrases inside any of these describe some other issue;
 * reading them as this issue's own once made an issue block itself.
 */
export function stripNonAuthoredText(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?^ {0,3}\1/gm, "")
    .replace(/<details\b[\s\S]*?<\/details>/gi, "")
    .replace(/`[^`\n]*`/g, "")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
}

export function parseBlockingRelationships(issue: Issue): number[] {
  const dependencies = new Set<number>();
  appendMatches(dependencies, stripNonAuthoredText(issue.body), BLOCKED_BY_PATTERN);
  dependencies.delete(issue.number);
  return uniqueSorted(dependencies);
}

export function parseBlockedIssueRelationships(issue: Issue): number[] {
  const blockedIssues = new Set<number>();
  appendMatches(blockedIssues, stripNonAuthoredText(issue.body), BLOCKS_PATTERN);
  blockedIssues.delete(issue.number);
  return uniqueSorted(blockedIssues);
}

export function parseLinkedIssueNumbers(text: string): number[] {
  const linkedIssues = new Set<number>();
  appendMatches(linkedIssues, text, LINKED_ISSUE_PATTERN);
  return uniqueSorted(linkedIssues);
}

export function parseClosingIssueNumbers(text: string): number[] {
  const closingIssues = new Set<number>();
  appendMatches(closingIssues, text, CLOSING_ISSUE_PATTERN);
  return uniqueSorted(closingIssues);
}

/**
 * Sort key for milestone ordering: lower sorts first. Milestones order the
 * work queue but never gate it — an issue from a later milestone is still
 * eligible to start; it is simply chosen after earlier-milestone issues.
 * Issues without a milestone sort after every milestoned issue.
 */
function milestoneOrder(issue: Issue): number {
  return issue.milestone?.number ?? Number.POSITIVE_INFINITY;
}

/** Record that `issueNumber` is blocked by `blocker`. An issue never blocks itself. */
function addBlocker(index: Map<number, Set<number>>, issueNumber: number, blocker: number): void {
  if (issueNumber === blocker) return;
  const blockers = index.get(issueNumber) ?? new Set<number>();
  blockers.add(blocker);
  index.set(issueNumber, blockers);
}

export function buildBlockedIssueIndex(issues: Issue[]): Record<number, number[]> {
  const blockedIssueIndex = new Map<number, Set<number>>();

  for (const issue of issues) {
    for (const blocker of parseBlockingRelationships(issue)) {
      addBlocker(blockedIssueIndex, issue.number, blocker);
    }

    for (const blockedIssue of parseBlockedIssueRelationships(issue)) {
      addBlocker(blockedIssueIndex, blockedIssue, issue.number);
    }

    // Parent/child relationship: a parent issue is blocked by each of its
    // open children. If this issue is a sub-issue, its parent cannot start
    // until this issue is resolved.
    if (issue.parentNumber !== undefined) {
      addBlocker(blockedIssueIndex, issue.parentNumber, issue.number);
    }

    // GitHub's native Issue Dependencies feature ("blocked by" configured
    // via the UI/API). This is distinct from body-text mentions and
    // sub-issue parent/child links.
    for (const blocker of issue.blockedByIssueNumbers ?? []) {
      addBlocker(blockedIssueIndex, issue.number, blocker);
    }
  }

  return Object.fromEntries(
    [...blockedIssueIndex.entries()]
      .sort(([left], [right]) => left - right)
      .map(([issueNumber, blockers]) => [issueNumber, uniqueSorted(blockers)]),
  );
}

/**
 * Find groups of open issues that block each other, directly or through a
 * chain, so none of them can ever start: the strongly connected components
 * (Tarjan) of size 2 or more in the blocker graph, restricted to open issues.
 * Each group is sorted ascending and the list is sorted by first member.
 *
 * Cycles are only reported, never broken: their members stay blocked until a
 * human removes one of the references.
 */
export function findDependencyCycles(
  index: Record<number, number[]>,
  openIssueNumbers: ReadonlySet<number>,
): number[][] {
  const discoveryOrder = new Map<number, number>();
  const lowLink = new Map<number, number>();
  const stack: number[] = [];
  const onStack = new Set<number>();
  const cycles: number[][] = [];

  const visit = (issueNumber: number): void => {
    const order = discoveryOrder.size;
    discoveryOrder.set(issueNumber, order);
    lowLink.set(issueNumber, order);
    stack.push(issueNumber);
    onStack.add(issueNumber);

    for (const blocker of index[issueNumber] ?? []) {
      if (!openIssueNumbers.has(blocker)) continue;
      if (!discoveryOrder.has(blocker)) {
        visit(blocker);
        lowLink.set(issueNumber, Math.min(lowLink.get(issueNumber)!, lowLink.get(blocker)!));
      } else if (onStack.has(blocker)) {
        lowLink.set(issueNumber, Math.min(lowLink.get(issueNumber)!, discoveryOrder.get(blocker)!));
      }
    }

    if (lowLink.get(issueNumber) !== order) return;
    const component: number[] = [];
    let member: number;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== issueNumber);
    if (component.length >= 2) {
      cycles.push(uniqueSorted(component));
    }
  };

  for (const issueNumber of uniqueSorted(Object.keys(index).map(Number))) {
    if (openIssueNumbers.has(issueNumber) && !discoveryOrder.has(issueNumber)) {
      visit(issueNumber);
    }
  }

  return cycles.sort((left, right) => left[0]! - right[0]!);
}

function isActiveSession(session: AgentSession): boolean {
  return ACTIVE_STATUSES.has(session.status);
}

function buildPullRequestIndex(pullRequests: PullRequest[]): Map<number, PullRequest> {
  const index = new Map<number, PullRequest>();
  for (const pullRequest of pullRequests) {
    for (const issueNumber of pullRequest.linkedIssueNumbers) {
      if (!index.has(issueNumber)) {
        index.set(issueNumber, pullRequest);
      }
    }
  }
  return index;
}

function getRelevantSessions(
  agentSessions: AgentSession[],
  issueNumbers: readonly number[],
  pullRequestNumber: number,
): AgentSession[] {
  const issueNumberSet = new Set(issueNumbers);
  return agentSessions
    .filter(
      (session) =>
        // An approval (#274) covers only the PR it was given to, never the
        // issue's other PRs.
        (session.phase === "approval"
          ? session.pullRequestNumber === pullRequestNumber
          : session.issueNumber !== undefined && issueNumberSet.has(session.issueNumber)) ||
        session.pullRequestNumber === pullRequestNumber,
    )
    .sort((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt));
}

function getLatestCompletedSession(agentSessions: readonly AgentSession[]): AgentSession | undefined {
  return [...agentSessions]
    .filter((session) => session.status === "completed")
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
}

function squashMergeAction(pullRequest: PullRequest) {
  return {
    type: "squash-merge" as const,
    pullRequestNumber: pullRequest.number,
    pullRequestTitle: pullRequest.title,
    pullRequestHeadRefName: pullRequest.headRefName,
    closingIssueNumbers: [...pullRequest.closingIssueNumbers],
    pullRequestBody: pullRequest.body,
  };
}

export type ReviewApproval = "awaiting-approval" | "approved";

/**
 * Where a PR stands with the human approval the `review` label holds it for
 * (#274), or undefined when it is not waiting on one:
 *
 * - `awaiting-approval`: parked. Shipyard requested review after a clean
 *   self-review and has nothing more to do on it until a human acts; the
 *   dashboard offers an Approve button.
 * - `approved`: a human approved it on the dashboard. The approval stands
 *   until the PR merges (#278): Shipyard carries it through whatever fixing,
 *   conflict resolution and re-review the PR needs first, then squash-merges
 *   it on an engine as soon as one is free and the merge gate allows.
 *
 * Mirrors the parking rules in `planPullRequestAction`: an unapproved PR with
 * an engine on it, a re-queue signal (converted to draft, new comments) or
 * merge conflicts is not waiting on anyone. Project mode is excluded — there
 * every PR waits for a human on GitHub, whatever its labels — as are `manual`
 * PRs.
 */
export function reviewApprovalState(
  pullRequest: PullRequest,
  snapshot: Pick<RepositorySnapshot, "issues" | "agentSessions">,
  projectModeEnabled = false,
): ReviewApproval | undefined {
  if (projectModeEnabled || pullRequest.state !== "open" || isManualPullRequest(pullRequest)) {
    return undefined;
  }
  const sessions = getRelevantSessions(
    snapshot.agentSessions,
    pullRequest.linkedIssueNumbers,
    pullRequest.number,
  );
  if (hasApproval(sessions)) return "approved";
  if (sessions.some(isActiveSession)) return undefined;
  if (pullRequest.draft || pullRequest.hasNewCommentsSinceLastRead || pullRequest.hasMergeConflicts) {
    return undefined;
  }
  const phase = getLatestCompletedSession(sessions)?.phase;
  if (phase === "request-review" && reviewGate(snapshot.issues)(pullRequest)) {
    return "awaiting-approval";
  }
  return undefined;
}

/**
 * Whether an open PR is parked for a person to review on GitHub, in Project
 * SDLC: Shipyard requested review after a clean self-review and has nothing more
 * to do on it until someone acts there. The dashboard's inbox lists it, with a
 * link, since nothing on the dashboard itself can move it on.
 *
 * Mirrors the parking rule in `planPullRequestAction`, the way
 * `reviewApprovalState` does for a review-gated PR outside project mode: a PR
 * with an engine on it, merge conflicts, or a re-queue signal — returned to
 * draft, commented on, or its issue moved back to Ready on the board — is
 * Shipyard's to work, not a person's. Outside project mode a parked PR is approved
 * on the dashboard instead, so this is false there, as it is for `manual` PRs.
 */
export function awaitsHumanReview(
  pullRequest: PullRequest,
  snapshot: Pick<RepositorySnapshot, "issues" | "agentSessions">,
  projectModeEnabled = false,
): boolean {
  if (!projectModeEnabled || pullRequest.state !== "open" || isManualPullRequest(pullRequest)) {
    return false;
  }
  const issueNumbers = pullRequest.linkedIssueNumbers;
  const sessions = getRelevantSessions(snapshot.agentSessions, issueNumbers, pullRequest.number);
  if (sessions.some(isActiveSession)) return false;
  if (pullRequest.draft || pullRequest.hasNewCommentsSinceLastRead || pullRequest.hasMergeConflicts) {
    return false;
  }
  const latest = getLatestCompletedSession(sessions);
  if (latest?.phase !== "request-review") return false;
  // The issue the planner reads the board for: the one the request was made
  // for, when the PR still links it, else the PR's first.
  const issueNumber =
    latest.issueNumber !== undefined && issueNumbers.includes(latest.issueNumber)
      ? latest.issueNumber
      : issueNumbers[0];
  const status = snapshot.issues.find((issue) => issue.number === issueNumber)?.projectStatus;
  return status?.toLowerCase() !== "ready";
}

/**
 * Whether an open PR is on the nominal rebase-needed path (#40): its last
 * squash-merge was refused because the base branch moved on, and the rebase
 * the planner schedules next (`resolve-conflicts`) has not started yet. Not an
 * error — the dashboard draws it as progress, the way it does checks running.
 *
 * Mirrors the `rebase-needed` rule in `planPullRequestAction`: the latest
 * completed session on the PR is the refusal, and no engine is on it. A
 * `manual` PR is a person's to move, never Shipyard's.
 */
export function pullRequestNeedsRebase(
  pullRequest: PullRequest,
  snapshot: Pick<RepositorySnapshot, "agentSessions">,
): boolean {
  if (pullRequest.state !== "open" || isManualPullRequest(pullRequest)) return false;
  const sessions = getRelevantSessions(
    snapshot.agentSessions,
    pullRequest.linkedIssueNumbers,
    pullRequest.number,
  );
  if (sessions.some(isActiveSession)) return false;
  return getLatestCompletedSession(sessions)?.phase === "rebase-needed";
}

/**
 * Whether Shipyard has already tried to fix a PR's failing checks on the
 * commit its branch is at now, and pushed nothing. A second try on the same
 * commit ends the same way: checks that fail on something only a person can
 * change — a gate on a human, a missing secret, a quota — once took a fleet
 * member through thousands of identical runs in a week, each one pushing
 * nothing. So the PR waits for a person instead. A new commit on its branch,
 * a comment on it from a person, or checks that pass take it up again.
 *
 * `sessions` are the PR's relevant sessions. A session records whether it
 * pushed nothing; one recorded before it did is known by having ended on the
 * same commit as an earlier try.
 */
function checksFixWouldRepeat(
  pullRequest: Pick<PullRequest, "headSha" | "hasNewCommentsSinceLastRead">,
  sessions: readonly AgentSession[],
): boolean {
  if (pullRequest.hasNewCommentsSinceLastRead) return false;
  const triesOnThisCommit = sessions.filter(
    (session) =>
      session.phase === "address-failing-checks" &&
      session.status === "completed" &&
      session.result?.pullRequestHeadSha === pullRequest.headSha,
  );
  return triesOnThisCommit.some((session) => session.result?.noCommitsPushed === true) || triesOnThisCommit.length >= 2;
}

/**
 * Whether an open PR's checks are failing and wait on a person, because
 * Shipyard's own fix for them on this commit pushed nothing
 * (`checksFixWouldRepeat`). Mirrors the planner: no engine is on it, and a
 * `manual` PR is a person's anyway, so it is never said of one.
 */
export function pullRequestChecksNeedPerson(
  pullRequest: PullRequest,
  snapshot: Pick<RepositorySnapshot, "agentSessions">,
): boolean {
  if (pullRequest.state !== "open" || isManualPullRequest(pullRequest)) return false;
  if (pullRequest.checksStatus !== "failure" || pullRequest.hasMergeConflicts) return false;
  const sessions = getRelevantSessions(
    snapshot.agentSessions,
    pullRequest.linkedIssueNumbers,
    pullRequest.number,
  );
  if (sessions.some(isActiveSession)) return false;
  return checksFixWouldRepeat(pullRequest, sessions);
}

/** Whether `sessions` (a PR's relevant sessions) hold a dashboard approval of it (#274). */
function hasApproval(sessions: readonly AgentSession[]): boolean {
  return sessions.some((session) => session.phase === "approval" && session.status === "completed");
}

/**
 * Whether a PR has a dashboard approval (#274). It stands until the PR merges
 * (#278), so all the work Shipyard does on the PR from then on carries out that
 * approval: an engine claimed on such a PR is getting it merged because of
 * the approval, not doing something else to it (#276).
 */
export function pullRequestIsApproved(
  pullRequest: Pick<PullRequest, "number" | "linkedIssueNumbers">,
  agentSessions: AgentSession[],
): boolean {
  return hasApproval(getRelevantSessions(agentSessions, pullRequest.linkedIssueNumbers, pullRequest.number));
}

/** Planned actions that run an agent, and so count against `MAX_AGENT_RUNS`. */
const AGENT_RUN_ACTIONS: ReadonlySet<OrchestratorAction["type"]> = new Set([
  "self-review",
  "address-failing-checks",
  "resolve-conflicts",
]);

/**
 * The next action for an open PR, held to `MAX_AGENT_RUNS`: when the next
 * step would run an agent and the work has already had its limit of runs, it
 * halts instead. Steps that run no agent (a squash-merge, a review request)
 * go ahead, and a PR parked waiting on a person stays parked, not halted.
 */
function planPullRequestAction(
  pullRequest: PullRequest,
  issueNumbers: readonly number[],
  agentSessions: AgentSession[],
  projectMode?: ProjectModeConfig,
  issueProjectStatuses?: ReadonlyMap<number, string>,
  reviewGated = false,
  checksTimeoutMs = DEFAULT_CHECKS_TIMEOUT_MS,
): OrchestratorAction | undefined {
  const action = planNextPullRequestAction(
    pullRequest,
    issueNumbers,
    agentSessions,
    projectMode,
    issueProjectStatuses,
    reviewGated,
    checksTimeoutMs,
  );
  if (!action || !AGENT_RUN_ACTIONS.has(action.type)) return action;
  const agentRuns = countAgentRuns(getRelevantSessions(agentSessions, issueNumbers, pullRequest.number));
  if (agentRuns < MAX_AGENT_RUNS) return action;
  return {
    type: "halt",
    issueNumber: action.issueNumber,
    pullRequestNumber: pullRequest.number,
    pullRequestHeadSha: pullRequest.headSha,
    reason: "run-limit",
    agentRuns,
  };
}

function planNextPullRequestAction(
  pullRequest: PullRequest,
  issueNumbers: readonly number[],
  agentSessions: AgentSession[],
  projectMode?: ProjectModeConfig,
  issueProjectStatuses?: ReadonlyMap<number, string>,
  reviewGated = false,
  checksTimeoutMs = DEFAULT_CHECKS_TIMEOUT_MS,
): OrchestratorAction | undefined {
  const primaryIssueNumber = issueNumbers[0];

  const sessionsOnWork = getRelevantSessions(agentSessions, issueNumbers, pullRequest.number);
  if (sessionsOnWork.some(isActiveSession)) {
    return undefined;
  }

  // Halted: nothing is planned until a person answers. Once they have, the
  // work carries on from where it stood before the halt.
  const latestOfAll = getLatestCompletedSession(sessionsOnWork);
  if (latestOfAll?.phase === "halted" && !pullRequestResumed(pullRequest, latestOfAll)) {
    return undefined;
  }
  const relevantSessions = sessionsOnWork.filter((session) => session.phase !== "halted");

  const latestCompletedSession = getLatestCompletedSession(relevantSessions);
  const completedSessionIssueNumber = latestCompletedSession?.issueNumber;
  const actionIssueNumber =
    completedSessionIssueNumber !== undefined &&
    issueNumbers.includes(completedSessionIssueNumber)
      ? completedSessionIssueNumber
      : primaryIssueNumber;

  type ActionWithoutIssueNumber = Exclude<OrchestratorAction, { type: "start-implementation" }> extends infer A
    ? A extends { issueNumber: number | undefined }
      ? Omit<A, "issueNumber">
      : never
    : never;

  function withIssueNumber<T extends ActionWithoutIssueNumber>(
    action: T,
  ): T & { issueNumber: number | undefined } {
    return { ...action, issueNumber: actionIssueNumber };
  }

  function haltAction(reason: HaltReason, agentRuns: number): OrchestratorAction {
    return withIssueNumber({
      type: "halt",
      pullRequestNumber: pullRequest.number,
      pullRequestHeadSha: pullRequest.headSha,
      reason,
      agentRuns,
    });
  }

  const agentRuns = countAgentRuns(sessionsOnWork);

  // The last run, which nothing has followed (not even a halt a person has
  // since answered), tried to fix what is still wrong on this very commit and
  // pushed nothing. Another run would see exactly what it saw — unless a
  // person has commented since it read the PR's comments: that comment goes
  // to one more run, the way a comment on a halted PR does.
  const lastRunMadeNoProgress =
    !pullRequest.hasNewCommentsSinceLastRead &&
    latestOfAll !== undefined &&
    latestOfAll === latestCompletedSession &&
    latestCompletedSession.result?.noCommitsPushed === true &&
    latestCompletedSession.result.pullRequestHeadSha === pullRequest.headSha;

  // Merge conflicts take priority over the normal self-review/merge flow.
  if (pullRequest.hasMergeConflicts) {
    if (lastRunMadeNoProgress && latestCompletedSession?.phase === "resolve-conflicts") {
      return haltAction("conflicts-unresolved", agentRuns);
    }
    return withIssueNumber({
      type: "resolve-conflicts",
      pullRequestNumber: pullRequest.number,
      pullRequestHeadSha: pullRequest.headSha,
    });
  }

  // Status-check gate: never advance to merge while checks are failing or
  // still running; also block self-review after code-changing phases.
  const mergeGateAction = ((): OrchestratorAction | undefined | "proceed" => {
    if (
      lastRunMadeNoProgress &&
      latestCompletedSession?.phase === "address-failing-checks" &&
      pullRequest.checksStatus === "failure"
    ) {
      return haltAction("checks-unfixed", agentRuns);
    }
    if (pullRequest.checksStatus === "failure") {
      // Shipyard's fix for these checks on this commit pushed nothing: the PR
      // waits for a person, not for the same fix again.
      if (checksFixWouldRepeat(pullRequest, relevantSessions)) return undefined;
      return withIssueNumber({
        type: "address-failing-checks",
        pullRequestNumber: pullRequest.number,
        pullRequestHeadSha: pullRequest.headSha,
      });
    }
    if (pullRequest.checksStatus === "pending") {
      // If a check has been running longer than the timeout threshold, treat
      // the stuck checks as a failure so Claude can investigate. The clock
      // starts when the oldest still-incomplete check started, never at the
      // commit date: that can predate the push by a whole Claude run, which
      // made freshly started suites look stuck and get cancelled a minute in.
      // A suite that outlasts a poll cycle but not the timeout runs to the end.
      const startedAt = pullRequest.pendingChecksStartedAt;
      if (startedAt !== undefined && Date.now() - Date.parse(startedAt) > checksTimeoutMs) {
        return withIssueNumber({
          type: "address-failing-checks",
          pullRequestNumber: pullRequest.number,
          pullRequestHeadSha: pullRequest.headSha,
        });
      }
      return undefined;
    }
    return "proceed";
  })();

  if (latestCompletedSession?.phase === "squash-merge") {
    // The squash merge has been completed — nothing left to do.
    // (The PR will disappear from listOpenPullRequests on the next iteration.)
    return undefined;
  }

  // A nominal squash-merge refusal: GitHub reported the base branch has
  // advanced since the PR was last updated. Schedule a resolve-conflicts to
  // bring the branch up to date, bypassing the CI gate — the rebase is needed
  // regardless of check state, and the base branch may already have fixed them.
  if (latestCompletedSession?.phase === "rebase-needed") {
    return withIssueNumber({
      type: "resolve-conflicts",
      pullRequestNumber: pullRequest.number,
      pullRequestHeadSha: pullRequest.headSha,
    });
  }

  // A human approved this parked PR on the dashboard (#274): carry on with
  // the squash-merge the review label held back, through the same merge gate
  // as every other merge. The approval stands until the PR merges (#278): a
  // PR converted back to draft or commented on since gets another
  // self-review, and one with failing checks or conflicts gets them fixed,
  // and then it merges, without coming back for approval. A request-review
  // after the approval (recorded before approvals stood) parks nothing.
  // Project mode never merges.
  const approved = !projectMode && hasApproval(relevantSessions);
  if (
    approved &&
    (latestCompletedSession?.phase === "approval" || latestCompletedSession?.phase === "request-review")
  ) {
    if (mergeGateAction !== "proceed") {
      return mergeGateAction;
    }
    if (pullRequest.draft || pullRequest.hasNewCommentsSinceLastRead) {
      return withIssueNumber({
        type: "self-review",
        pullRequestNumber: pullRequest.number,
        pullRequestHeadSha: pullRequest.headSha,
      });
    }
    return withIssueNumber(squashMergeAction(pullRequest));
  }

  // After human review was requested (project mode or a review-gated PR),
  // handle re-queue conditions; otherwise the PR stays parked for the human.
  if ((projectMode || reviewGated) && latestCompletedSession?.phase === "request-review") {
    // PR converted to draft → human wants more work done.
    const needsWork =
      pullRequest.draft ||
      pullRequest.hasNewCommentsSinceLastRead ||
      // Issue moved back to "Ready" in the project board (project mode only).
      (projectMode !== undefined &&
        actionIssueNumber !== undefined &&
        issueProjectStatuses?.get(actionIssueNumber)?.toLowerCase() === "ready");

    if (!needsWork) {
      // Waiting for human review — nothing to do this iteration.
      return undefined;
    }
    if (mergeGateAction !== "proceed") {
      return mergeGateAction;
    }
    return withIssueNumber({
      type: "self-review",
      pullRequestNumber: pullRequest.number,
      pullRequestHeadSha: pullRequest.headSha,
    });
  }

  // After a code-changing phase, check CI before the next self-review.
  if (
    latestCompletedSession?.phase === "implementation" ||
    latestCompletedSession?.phase === "address-failing-checks" ||
    latestCompletedSession?.phase === "resolve-conflicts"
  ) {
    if (mergeGateAction !== "proceed") {
      return mergeGateAction;
    }
    return withIssueNumber({
      type: "self-review",
      pullRequestNumber: pullRequest.number,
      pullRequestHeadSha: pullRequest.headSha,
    });
  }

  if (latestCompletedSession?.phase === "self-review") {
    if (latestCompletedSession.result?.madeChanges) {
      // Self-review pushed new commits — check CI before the next pass.
      if (mergeGateAction !== "proceed") {
        return mergeGateAction;
      }
      return withIssueNumber({
        type: "self-review",
        pullRequestNumber: pullRequest.number,
        pullRequestHeadSha: pullRequest.headSha,
      });
    }

    // Clean self-review of a PR a human has approved (#278): the human was
    // the second reviewer, and the approval stands — squash-merge it.
    if (approved) {
      if (mergeGateAction !== "proceed") {
        return mergeGateAction;
      }
      return withIssueNumber(squashMergeAction(pullRequest));
    }

    // Clean self-review. In project mode or on a review-gated PR, one clean
    // pass → request human review (never auto-merge). The human is the
    // second reviewer.
    if (projectMode || reviewGated) {
      if (mergeGateAction !== "proceed") {
        return mergeGateAction;
      }
      return withIssueNumber({
        type: "request-review",
        pullRequestNumber: pullRequest.number,
        reviewers: projectMode?.reviewers ?? [],
      });
    }

    // Non-project mode: check if the immediately preceding completed session
    // was also a clean self-review. Two consecutive clean passes → squash-merge.
    const completedBeforeLatest = relevantSessions
      .filter((s) => s.status === "completed" && s.id !== latestCompletedSession.id)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
    const penultimate = completedBeforeLatest[0];
    if (penultimate?.phase === "self-review" && !penultimate.result?.madeChanges) {
      if (mergeGateAction !== "proceed") {
        return mergeGateAction;
      }
      return withIssueNumber(squashMergeAction(pullRequest));
    }

    // Only one clean pass so far — run another self-review immediately.
    // No CI gate here: no new commits were pushed by the clean review, so
    // there is nothing new for CI to test. The merge step below still gates
    // on CI passing before squash-merging.
    return withIssueNumber({
      type: "self-review",
      pullRequestNumber: pullRequest.number,
      pullRequestHeadSha: pullRequest.headSha,
    });
  }

  // No prior session (or an unrecognized legacy phase): run the first
  // self-review, waiting for CI first.
  if (mergeGateAction !== "proceed") {
    return mergeGateAction;
  }
  return withIssueNumber({
    type: "self-review",
    pullRequestNumber: pullRequest.number,
    pullRequestHeadSha: pullRequest.headSha,
  });
}

function countImplementationSessionsWithoutPullRequests(
  agentSessions: AgentSession[],
  openIssueNumbers: ReadonlySet<number>,
  pullRequestIndex: Map<number, PullRequest>,
): number {
  const issueNumbers = new Set<number>();
  for (const session of agentSessions) {
    if (
      session.phase === "implementation" &&
      isActiveSession(session) &&
      session.issueNumber !== undefined &&
      openIssueNumbers.has(session.issueNumber) &&
      !pullRequestIndex.has(session.issueNumber)
    ) {
      issueNumbers.add(session.issueNumber);
    }
  }

  return issueNumbers.size;
}

/**
 * Rewrite `Refs #N` into `Closes #N` for the issues this PR closes. GitHub has
 * no "refs" keyword, so such a line links nothing and closes nothing while
 * still reading to a human as if it did. Only the numbers the PR genuinely
 * closes are touched, so a passing mention of some other issue is left alone.
 */
function rewriteRefsAsClosing(body: string, closingIssueNumbers: readonly number[]): string {
  const closingIssues = new Set(closingIssueNumbers);
  if (closingIssues.size === 0) return body;
  return body.replace(/\brefs\s*:?\s*#(\d+)\b/gi, (match, digits: string) =>
    closingIssues.has(Number(digits)) ? `Closes #${digits}` : match,
  );
}

export function buildMergedPullRequestBody(
  pullRequestBody: string,
  closingIssueNumbers: readonly number[],
): string {
  const baseBody = rewriteRefsAsClosing(pullRequestBody.trim(), closingIssueNumbers);
  const existingClosingIssues = new Set(parseClosingIssueNumbers(baseBody));
  const missingClosingReferences = uniqueSorted(closingIssueNumbers)
    .filter((issueNumber) => !existingClosingIssues.has(issueNumber))
    .map((issueNumber) => `Closes #${issueNumber}`);

  return [baseBody, ...missingClosingReferences].filter(Boolean).join("\n\n");
}

export function buildPlan(
  snapshot: RepositorySnapshot,
  maxConcurrency = 3,
  projectMode?: ProjectModeConfig,
  focusMode = false,
  checksTimeoutMs = DEFAULT_CHECKS_TIMEOUT_MS,
): OrchestratorPlan {
  const issues = sortByCreatedAt(snapshot.issues.filter((issue) => issue.state === "open"));
  const pullRequests = sortByCreatedAt(
    snapshot.pullRequests.filter((pullRequest) => pullRequest.state === "open"),
  );
  const openIssueNumbers = new Set(issues.map((issue) => issue.number));
  // In focus mode, the only issues in scope are open issues carrying the
  // "focus" label. A pull request is in scope only when it advances one of
  // these issues; otherwise Shipyard would keep reviewing/merging PRs for
  // non-focus issues, defeating focus mode (the bug where focus mode still
  // worked on every issue that already had a PR).
  const focusIssueNumbers = new Set(
    issues.filter((issue) => issue.labels.includes(FOCUS_LABEL)).map((issue) => issue.number),
  );
  const isFocusPullRequest = (pullRequest: PullRequest): boolean =>
    pullRequest.linkedIssueNumbers.some((issueNumber) => focusIssueNumbers.has(issueNumber));
  const isReviewGatedPullRequest = reviewGate(issues);
  const blockedIssueIndex = buildBlockedIssueIndex(issues);

  // Only expose open blockers to the dashboard — a closed issue no longer blocks anything.
  const blockedIssueNumbers: Record<number, number[]> = {};
  for (const [issueNum, blockers] of Object.entries(blockedIssueIndex)) {
    const openBlockers = blockers.filter((b) => openIssueNumbers.has(b));
    if (openBlockers.length > 0) {
      blockedIssueNumbers[Number(issueNum)] = openBlockers;
    }
  }
  // Members of a cycle stay blocked (each has an open blocker); the cycle is
  // reported so the caller can say why none of them ever starts.
  const dependencyCycles = findDependencyCycles(blockedIssueIndex, openIssueNumbers);

  const pullRequestIndex = buildPullRequestIndex(pullRequests);

  // Build a map of issue number → project status for use in planPullRequestAction.
  const issueProjectStatuses = new Map(
    issues
      .filter((i) => i.projectStatus !== undefined)
      .map((i) => [i.number, i.projectStatus!]),
  );

  const actions: OrchestratorAction[] = [];
  // Count only PRs that still occupy an engine cylinder. A PR with an active
  // session or a planned orchestrator action is live work; a PR parked
  // awaiting human review (ready-for-review, post `request-review` with no
  // re-queue signal) or already squash-merged needs no cylinder time. If
  // those parked PRs are counted against `maxConcurrency` they starve new
  // issues of capacity and leave cylinders idle — which is exactly the bug
  // where three PRs ready-for-review froze all three cylinders.
  let livePullRequestCount = 0;
  for (const pullRequest of pullRequests) {
    // PRs labelled "manual" are parked: Shipyard plans no action for them and
    // does not count them against concurrency. Their linked issues are still
    // marked unavailable below, so the issue is not re-implemented.
    if (isManualPullRequest(pullRequest)) {
      continue;
    }
    // In focus mode, PRs that don't advance a focus-labelled issue are out of
    // scope: plan no action and don't count them against concurrency, so
    // cylinders stay free for focus work.
    if (focusMode && !isFocusPullRequest(pullRequest)) {
      continue;
    }
    const hasActiveSession = getRelevantSessions(
      snapshot.agentSessions,
      pullRequest.linkedIssueNumbers,
      pullRequest.number,
    ).some(isActiveSession);
    const action = planPullRequestAction(
      pullRequest,
      pullRequest.linkedIssueNumbers,
      snapshot.agentSessions,
      projectMode,
      issueProjectStatuses,
      isReviewGatedPullRequest(pullRequest),
      checksTimeoutMs,
    );
    if (action) {
      actions.push(action);
    }
    if (action || hasActiveSession) {
      livePullRequestCount += 1;
    }
  }

  const implementationSessionsWithoutPullRequests = countImplementationSessionsWithoutPullRequests(
    snapshot.agentSessions,
    openIssueNumbers,
    pullRequestIndex,
  );
  const remainingCapacity = Math.max(
    0,
    maxConcurrency - livePullRequestCount - implementationSessionsWithoutPullRequests,
  );

  if (remainingCapacity === 0) {
    return { actions, blockedIssueNumbers, dependencyCycles };
  }

  const unavailableIssueNumbers = new Set<number>();
  for (const pullRequest of pullRequests) {
    for (const issueNumber of pullRequest.linkedIssueNumbers) {
      unavailableIssueNumbers.add(issueNumber);
    }
  }

  for (const session of snapshot.agentSessions) {
    if (isActiveSession(session) && session.issueNumber !== undefined) {
      unavailableIssueNumbers.add(session.issueNumber);
    }
  }

  const eligibleIssues = issues.filter((issue) => {
    if (unavailableIssueNumbers.has(issue.number)) {
      return false;
    }

    // Issues labelled "manual" are never picked up automatically.
    if (issue.labels.includes(MANUAL_LABEL)) {
      return false;
    }

    // A halted issue waits for a person (see `issueHalt`).
    if (issueHalt(issue, snapshot) !== undefined) {
      return false;
    }

    // In focus mode, only issues with the "focus" label are picked up.
    if (focusMode && !issue.labels.includes(FOCUS_LABEL)) {
      return false;
    }

    // In project mode, pick up "Ready" issues and also "In Progress" issues
    // that have no linked open PR/session (guarded above by unavailableIssueNumbers).
    if (
      projectMode &&
      !PROJECT_START_STATUSES.has((issue.projectStatus ?? "").trim().toLowerCase())
    ) {
      return false;
    }

    // Fail closed: if the GitHub-native dependency lookup for this issue
    // failed this cycle, its blocker status is unknown. Never start it — a
    // failed lookup must not be mistaken for "no blockers" (the regression
    // that let blocked issues get picked up under intermittent API errors).
    // The flag clears on the next cycle once the lookup succeeds.
    if (issue.blockersUnknown) {
      return false;
    }

    const blockers = blockedIssueIndex[issue.number] ?? [];
    if (!blockers.every((blocker) => !openIssueNumbers.has(blocker))) {
      return false;
    }

    return true;
  });

  // Choose which eligible issues to start. Milestones are an ordering
  // mechanism, not a gate: every eligible issue can start regardless of its
  // milestone, but earlier-milestone issues are picked first. Bugs jump ahead
  // of everything; within the same priority, earlier milestones win; an issue
  // without a milestone sorts after all milestoned ones. Remaining ties fall
  // back to created-at order, which is preserved because `issues` is already
  // sorted by created-at and the sort below is stable.
  const prioritizedEligibleIssues = [...eligibleIssues].sort((left, right) => {
    const priorityDifference = issuePriority(left) - issuePriority(right);
    if (priorityDifference !== 0) {
      return priorityDifference;
    }
    return milestoneOrder(left) - milestoneOrder(right);
  });

  for (const issue of prioritizedEligibleIssues.slice(0, remainingCapacity)) {
    const agentRuns = countAgentRuns(
      snapshot.agentSessions.filter((session) => session.issueNumber === issue.number),
    );
    actions.push(
      agentRuns >= MAX_AGENT_RUNS
        ? {
            type: "halt",
            issueNumber: issue.number,
            pullRequestNumber: undefined,
            pullRequestHeadSha: undefined,
            reason: "run-limit",
            agentRuns,
          }
        : { type: "start-implementation", issueNumber: issue.number },
    );
  }

  return { actions, blockedIssueNumbers, dependencyCycles };
}
