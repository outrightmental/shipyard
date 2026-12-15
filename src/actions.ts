import {
  buildMergedPullRequestBody,
  DEFAULT_CHECKS_TIMEOUT_MS,
  MAX_AGENT_RUNS,
  REVIEW_LABEL,
  reviewApprovalState,
} from "./orchestrator.js";
import { BaseBranchModifiedError } from "./github.js";
import { isClaudeUsageLimitMessage } from "./claude-agent.js";
import type {
  AgentSession,
  AgentSessionPhase,
  AgentSessionResult,
  AgentSessionStatus,
  Issue,
  OrchestratorAction,
  PullRequest,
  RepositorySnapshot,
} from "./types.js";

export interface ActionGitHubClient {
  getDefaultBranch(): Promise<string>;
  createPullRequest(input: {
    title: string;
    body: string;
    head: string;
    base: string;
    draft?: boolean;
  }): Promise<{ number: number; headSha: string; created: boolean }>;
  updatePullRequestBody(pullRequestNumber: number, body: string): Promise<void>;
  squashMergePullRequest(
    pullRequestNumber: number,
    subject: string,
    body: string,
  ): Promise<void>;
  listFailingCheckRuns(input: {
    pullRequestNumber: number;
    headSha: string;
    /** Incomplete checks running longer than this are reported as stalled. */
    stalledAfterMs?: number;
  }): Promise<Array<{ name: string; logExcerpt: string }>>;
  /**
   * Cancel this PR's own workflow runs (its head SHA and branch) that are
   * still incomplete more than `runningLongerThanMs` after they started.
   * Never touches a run belonging to another PR. Returns how many it cancelled.
   */
  cancelStalledWorkflowRunsForPullRequest(input: {
    pullRequestNumber: number;
    headSha: string;
    headRefName: string;
    runningLongerThanMs: number;
  }): Promise<number>;
  /** Posts a comment on a PR and returns its numeric id. */
  postComment(pullRequestNumber: number, body: string): Promise<number>;
  listPullRequestComments(
    pullRequestNumber: number,
    options?: { excludeCommentIds?: ReadonlySet<number> },
  ): Promise<
    Array<{ id: number; author: string; body: string; createdAt: string; url?: string; kind?: string }>
  >;
  /** Adds the 👀 reaction to a PR comment, marking it as read. */
  addEyesReaction(comment: { id: number; kind?: string }): Promise<void>;
  /** Convert a PR from draft to ready-for-review (no-op if already ready). */
  markPullRequestReadyForReview?(pullRequestNumber: number): Promise<void>;
  /** Add labels to a pull request. */
  addLabelsToPullRequest?(pullRequestNumber: number, labels: string[]): Promise<void>;
  /** Request review from specific GitHub users. */
  requestPullRequestReview?(pullRequestNumber: number, reviewers: string[]): Promise<void>;
  /** Move an issue to a project status (e.g. "In Progress"). */
  moveIssueToProjectStatus?(projectNumber: number, issueNumber: number, status: string): Promise<void>;
}

export interface ActionClaudeAgentClient {
  implementIssue(params: {
    owner: string;
    repo: string;
    issueNumber: number;
    issueTitle: string;
    issueBody: string;
    baseBranch: string;
  }): Promise<{
    branch: string;
    pullRequestTitle: string;
    pullRequestBody: string;
    headSha: string;
    /** Set when the run was interrupted but its committed work was salvaged. */
    incomplete?: boolean;
    /** Why the run did not finish. Present whenever `incomplete` is true. */
    failureReason?: string;
  }>;
  selfReview(params: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    pullRequestTitle: string;
    pullRequestBody: string;
    headRefName: string;
    baseRefName: string;
    issueNumber?: number;
    issueTitle?: string;
    issueBody?: string;
    userComments?: ReadonlyArray<{
      author: string;
      body: string;
      createdAt: string;
      url?: string;
      kind?: string;
    }>;
  }): Promise<{
    madeChanges: boolean;
    headSha: string;
    commentResponses?: ReadonlyArray<{ index: number; response: string }>;
  }>;
  resolveMergeConflicts(params: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    headRefName: string;
    baseRefName: string;
    userComments?: ReadonlyArray<{ author: string; body: string; createdAt: string }>;
  }): Promise<{ headSha: string }>;
  addressFailingChecks(params: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    headRefName: string;
    baseRefName: string;
    failingChecks: ReadonlyArray<{ name: string; logExcerpt: string }>;
    userComments?: ReadonlyArray<{ author: string; body: string; createdAt: string }>;
  }): Promise<{ headSha: string }>;
  generateFinalDescription(params: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    pullRequestTitle: string;
    pullRequestBody: string;
    headRefName: string;
    baseRefName: string;
    closingIssueNumbers: readonly number[];
  }): Promise<string>;
}

export interface ActionSessionStore {
  createSession(input: {
    issueNumber?: number | undefined;
    pullRequestNumber?: number;
    phase: AgentSessionPhase;
    status?: AgentSessionStatus;
    result?: AgentSessionResult;
  }): Promise<unknown>;
  /** Mark a session completed, optionally attaching the PR it produced. */
  completeSession?(
    sessionId: string,
    result?: AgentSessionResult,
    pullRequestNumber?: number,
  ): Promise<unknown>;
  /** Mark a session failed, so an interrupted run still leaves a record. */
  failSession?(sessionId: string, result?: AgentSessionResult): Promise<unknown>;
  /** Record the ISO timestamp of the most recent PR comment Shipyard has read. */
  setLastReadCommentAt?(pullRequestNumber: number, createdAt: string): Promise<void>;
  /** Returns the ids of comments Shipyard has already posted on a PR. */
  getPostedCommentIds?(pullRequestNumber: number): Promise<number[]>;
  /** Persist the id of a comment Shipyard just posted on a PR. */
  recordPostedCommentId?(pullRequestNumber: number, commentId: number): Promise<void>;
}

export interface ExecuteActionContext {
  owner: string;
  repo: string;
  /** All open issues in the snapshot — used to look up issue title/body when implementing. */
  issues: ReadonlyArray<Issue>;
  /** All open pull requests in the snapshot — used to look up branch / base. */
  pullRequests: ReadonlyArray<PullRequest>;
  /** When set, enables Human-in-the-Loop project mode behaviours. */
  projectMode?: {
    projectNumber: number;
    reviewers: string[];
  };
  /**
   * How long this repository's checks may run before the unfinished ones count
   * as stalled and their workflow runs are cancelled. The planner uses the same
   * limit to decide that checks are stuck. Defaults to DEFAULT_CHECKS_TIMEOUT_MS.
   */
  checksTimeoutMs?: number;
  /**
   * All agent sessions from the snapshot — used to count prior rebase-needed
   * attempts on a PR before escalating to a genuine failure.
   */
  agentSessions?: ReadonlyArray<AgentSession>;
}

/**
 * How many consecutive `rebase-needed` sessions a PR may accumulate before
 * the next base-branch-modified merge refusal is treated as a genuine failure
 * rather than another nominal rebase cycle.
 */
export const MAX_REBASE_BEFORE_FAILURE = 3;

function findIssue(context: ExecuteActionContext, issueNumber: number): Issue {
  const issue = context.issues.find((candidate) => candidate.number === issueNumber);
  if (!issue) {
    throw new Error(`Issue #${issueNumber} not found in the current snapshot.`);
  }
  return issue;
}

function findPullRequest(
  context: ExecuteActionContext,
  pullRequestNumber: number,
): PullRequest {
  const pullRequest = context.pullRequests.find(
    (candidate) => candidate.number === pullRequestNumber,
  );
  if (!pullRequest) {
    throw new Error(`Pull request #${pullRequestNumber} not found in the current snapshot.`);
  }
  return pullRequest;
}

/**
 * Fetches the human comments on a PR, excluding any comment Shipyard has
 * itself posted (tracked by persisted comment id) and any comment already
 * marked read with a 👀 reaction — so a comment is addressed exactly once,
 * not re-read on every cycle.
 */
async function fetchHumanComments(
  gitHubClient: ActionGitHubClient,
  sessionStore: ActionSessionStore,
  pullRequestNumber: number,
): Promise<Array<{ id: number; author: string; body: string; createdAt: string; url?: string; kind?: string }>> {
  const postedIds = (await sessionStore.getPostedCommentIds?.(pullRequestNumber)) ?? [];
  return gitHubClient.listPullRequestComments(pullRequestNumber, {
    excludeCommentIds: new Set(postedIds),
  });
}

/**
 * Posts a comment on a PR and persists its id so Shipyard never re-reads its
 * own comment.
 */
async function postAndRecordComment(
  gitHubClient: Pick<ActionGitHubClient, "postComment">,
  sessionStore: ActionSessionStore,
  pullRequestNumber: number,
  body: string,
): Promise<void> {
  const commentId = await gitHubClient.postComment(pullRequestNumber, body);
  await sessionStore.recordPostedCommentId?.(pullRequestNumber, commentId);
}

/** Adds the 👀 reaction to each comment, marking it as read by Shipyard. */
async function markCommentsAsRead(
  gitHubClient: ActionGitHubClient,
  comments: ReadonlyArray<{ id: number; kind?: string }>,
): Promise<void> {
  for (const comment of comments) {
    await gitHubClient.addEyesReaction(comment);
  }
}

export type ApprovePullRequestResult =
  | {
      approved: true;
      /** The PR's checks are still running: it merges once they pass. */
      checksPending: boolean;
    }
  | { approved: false; reason: string };

/** Why `approvePullRequest` records nothing for a PR an earlier approval covers. */
export const ALREADY_APPROVED_REASON = "it is already approved";

/**
 * Record a human's approval of a review-gated PR from the dashboard's Approve
 * button (#274). The approval is an `approval` session in the store; the
 * planner reads it and carries on with the squash-merge the `review` label
 * held back, on an engine and through the usual merge gate. Nothing is merged
 * here, and nothing is sent to GitHub — see `commentOnApproval`.
 *
 * Refused, with the reason, unless the PR is parked awaiting approval right
 * now (see `reviewApprovalState`) and its checks are not failing — an
 * approval never merges over red checks. Pending checks are fine: the merge
 * waits for them.
 */
export async function approvePullRequest(
  sessionStore: ActionSessionStore,
  snapshot: RepositorySnapshot,
  pullRequestNumber: number,
  options: { projectModeEnabled?: boolean; dryRun?: boolean } = {},
): Promise<ApprovePullRequestResult> {
  const pullRequest = snapshot.pullRequests.find(
    (candidate) => candidate.number === pullRequestNumber && candidate.state === "open",
  );
  if (!pullRequest) {
    return { approved: false, reason: "it is not open" };
  }
  const state = reviewApprovalState(pullRequest, snapshot, options.projectModeEnabled ?? false);
  if (state === "approved") {
    return { approved: false, reason: ALREADY_APPROVED_REASON };
  }
  if (state !== "awaiting-approval") {
    return { approved: false, reason: "it is not waiting on approval" };
  }
  if (pullRequest.checksStatus === "failure") {
    return { approved: false, reason: "its checks are failing" };
  }
  if (options.dryRun) {
    return { approved: false, reason: "--dry-run records nothing" };
  }

  await sessionStore.createSession({
    issueNumber: pullRequest.linkedIssueNumbers[0],
    pullRequestNumber,
    phase: "approval",
    status: "completed",
  });
  return { approved: true, checksPending: pullRequest.checksStatus === "pending" };
}

/**
 * Record a dashboard approval on GitHub as well, with a comment on the PR —
 * GitHub will not let Shipyard's own token submit an approving review of a PR it
 * opened. The comment's id is kept so Shipyard never reads it back as feedback.
 */
export async function commentOnApproval(
  gitHubClient: Pick<ActionGitHubClient, "postComment">,
  sessionStore: ActionSessionStore,
  pullRequestNumber: number,
  checksPending: boolean,
): Promise<void> {
  await postAndRecordComment(
    gitHubClient,
    sessionStore,
    pullRequestNumber,
    checksPending
      ? "Approved on the Shipyard dashboard. Shipyard will squash-merge this PR once its checks pass."
      : "Approved on the Shipyard dashboard. Shipyard is squash-merging this PR.",
  );
}

/** The one comment Shipyard posts when it halts a piece of work at the run limit. */
export function haltComment(agentRuns: number, onPullRequest: boolean): string {
  const resume = onPullRequest
    ? "Comment here to say what to do and Shipyard resumes, handing your comment to the next run; pushing to the branch resumes it too."
    : "Comment on this issue to say what to do, and Shipyard resumes.";
  return (
    `**Halted: this needs a person.** Shipyard has run ${agentRuns} agent sessions on this without finishing it, ` +
    `which is its limit (${MAX_AGENT_RUNS}). It will do nothing more here until someone answers.\n\n` +
    `${resume} Label it \`manual\` to keep Shipyard off it.`
  );
}

export interface ExecuteActionResult {
  /**
   * True when a branch-modifying action (address-review-comments,
   * address-failing-checks, resolve-conflicts) completed but the branch HEAD
   * SHA did not change — i.e. Claude ran but pushed no new commits.
   */
  noCommitsPushed?: boolean;
  /**
   * True when the implementation run was interrupted but its committed work was
   * salvaged and pushed as an incomplete draft PR. The issue is not done.
   */
  incompleteImplementation?: boolean;
  /**
   * True when a `squash-merge` action returned without merging because GitHub
   * refused the merge for a stale base branch (the nominal `rebase-needed`
   * path). The PR was NOT merged, so callers must not treat its issues as
   * closed — no merge-grace, no "merged" lifecycle broadcast.
   */
  mergeDeferred?: boolean;
}

/**
 * Agent runs on an open PR whose failures would otherwise leave no session
 * behind: each records its session only once it has succeeded. A failed one is
 * recorded `failed` so it counts against `MAX_AGENT_RUNS` — a run that fails
 * every time burns as much as one that succeeds. (`start-implementation` opens
 * its own session before it runs and fails that.)
 */
type PullRequestAgentRun = Extract<
  OrchestratorAction,
  { type: "self-review" | "address-failing-checks" | "resolve-conflicts" }
>;

function isPullRequestAgentRun(action: OrchestratorAction): action is PullRequestAgentRun {
  return (
    action.type === "self-review" ||
    action.type === "address-failing-checks" ||
    action.type === "resolve-conflicts"
  );
}

export async function executeAction(
  gitHubClient: ActionGitHubClient,
  sessionStore: ActionSessionStore,
  claudeAgentClient: ActionClaudeAgentClient,
  action: OrchestratorAction,
  dryRun: boolean,
  context: ExecuteActionContext,
): Promise<ExecuteActionResult> {
  if (dryRun) {
    return {};
  }
  if (!isPullRequestAgentRun(action)) {
    return runAction(gitHubClient, sessionStore, claudeAgentClient, action, context);
  }
  try {
    return await runAction(gitHubClient, sessionStore, claudeAgentClient, action, context);
  } catch (error) {
    // A usage limit says nothing about the work: nothing ran, so nothing counts.
    const message = error instanceof Error ? error.message : String(error);
    if (!isClaudeUsageLimitMessage(message)) {
      await sessionStore
        .createSession({
          issueNumber: action.issueNumber,
          pullRequestNumber: action.pullRequestNumber,
          phase: action.type,
          status: "failed",
        })
        .catch(() => undefined);
    }
    throw error;
  }
}

async function runAction(
  gitHubClient: ActionGitHubClient,
  sessionStore: ActionSessionStore,
  claudeAgentClient: ActionClaudeAgentClient,
  action: OrchestratorAction,
  context: ExecuteActionContext,
): Promise<ExecuteActionResult> {
  switch (action.type) {
    case "start-implementation": {
      const issue = findIssue(context, action.issueNumber);

      // In project mode, mark the issue as "In Progress" before starting work.
      if (context.projectMode && gitHubClient.moveIssueToProjectStatus) {
        await gitHubClient.moveIssueToProjectStatus(
          context.projectMode.projectNumber,
          issue.number,
          "In Progress",
        );
      }

      let implementation: Awaited<ReturnType<typeof claudeAgentClient.implementIssue>>;
      let pullRequestBody: string;
      let created: { number: number; headSha: string; created: boolean };
      // Open the session record *before* the run, not after the PR exists.
      // Recording only on success meant a killed run left no trace at all: no
      // evidence the issue had ever been attempted, and nothing for the
      // concurrency accounting in countImplementationSessionsWithoutPullRequests
      // to see. It is marked failed or completed below.
      const implementationSession = await sessionStore.createSession({
        issueNumber: issue.number,
        phase: "implementation",
        status: "in_progress",
      });
      const sessionId =
        typeof implementationSession === "object" &&
        implementationSession !== null &&
        "id" in implementationSession
          ? String((implementationSession as { id: unknown }).id)
          : undefined;
      try {
        const baseBranch = await gitHubClient.getDefaultBranch();
        implementation = await claudeAgentClient.implementIssue({
          owner: context.owner,
          repo: context.repo,
          issueNumber: issue.number,
          issueTitle: issue.title,
          issueBody: issue.body,
          baseBranch,
        });
        // Every PR body Shipyard opens carries "Closes #N", incomplete ones
        // included: that is the only wording GitHub acts on, and an incomplete
        // PR with no usable reference is worse than one that could be merged
        // early — the issue loses its link to the work entirely. An unfinished
        // implementation is held back by staying a draft with the warning
        // banner from buildIncompletePullRequestBody, not by its wording.
        pullRequestBody = buildMergedPullRequestBody(implementation.pullRequestBody, [
          issue.number,
        ]);
        created = await gitHubClient.createPullRequest({
          title: implementation.pullRequestTitle,
          body: pullRequestBody,
          head: implementation.branch,
          base: baseBranch,
          draft: true,
        });
      } catch (error) {
        if (sessionId !== undefined) {
          // A usage limit says nothing about the work: nothing ran, so it does
          // not count against `MAX_AGENT_RUNS`.
          const message = error instanceof Error ? error.message : String(error);
          await sessionStore.failSession?.(
            sessionId,
            isClaudeUsageLimitMessage(message) ? { usageLimited: true } : undefined,
          );
        }
        // Implementation (or PR open) failed after we already moved the issue
        // to "In Progress". Without this revert the issue would be stuck:
        // the planner only picks up "Ready" issues, so it would never be
        // retried on a future cycle.
        if (context.projectMode && gitHubClient.moveIssueToProjectStatus) {
          try {
            await gitHubClient.moveIssueToProjectStatus(
              context.projectMode.projectNumber,
              issue.number,
              "Ready",
            );
          } catch (revertError) {
            console.warn(
              `[shipyard] Failed to revert issue #${issue.number} to "Ready" after implementation error: ${String(revertError)}`,
            );
          }
        }
        throw error;
      }
      if (!created.created) {
        const existingPullRequest = context.pullRequests.find(
          (pullRequest) => pullRequest.headRefName === implementation.branch,
        );
        if (existingPullRequest !== undefined && existingPullRequest.body.trim() !== pullRequestBody.trim()) {
          await gitHubClient.updatePullRequestBody(created.number, pullRequestBody);
        }
      }
      // A `review`-labelled issue passes its label to the PR so the
      // no-auto-merge gate survives even if the issue is closed or
      // relabelled while the PR is in flight.
      if (
        created.created &&
        issue.labels.includes(REVIEW_LABEL) &&
        gitHubClient.addLabelsToPullRequest
      ) {
        try {
          await gitHubClient.addLabelsToPullRequest(created.number, [REVIEW_LABEL]);
        } catch (error) {
          console.warn(
            `[shipyard] Failed to copy the "${REVIEW_LABEL}" label onto PR #${created.number}: ${String(error)}`,
          );
        }
      }
      if (sessionId !== undefined && sessionStore.completeSession) {
        await sessionStore.completeSession(
          sessionId,
          { pullRequestHeadSha: created.headSha, pullRequestBody },
          created.number,
        );
      } else if (created.created) {
        // Store implementation without completeSession (test fakes, older
        // adapters): fall back to the original write-on-success behaviour.
        await sessionStore.createSession({
          issueNumber: issue.number,
          pullRequestNumber: created.number,
          phase: "implementation",
          status: "completed",
          result: { pullRequestHeadSha: created.headSha, pullRequestBody },
        });
      }
      if (implementation.incomplete) {
        // The run was cut short but had committed usable work, which has been
        // pushed and opened as a draft. Say so loudly: it needs a human, and it
        // must not be mistaken for a finished implementation.
        console.warn(
          `[shipyard] Issue #${issue.number}: opened PR #${created.number} as an INCOMPLETE draft — ` +
            `the agent was interrupted (${implementation.failureReason?.split("\n")[0] ?? "unknown reason"}).`,
        );
        return { incompleteImplementation: true };
      }
      return {};
    }

    case "self-review": {
      const pullRequest = findPullRequest(context, action.pullRequestNumber);
      const issue =
        action.issueNumber !== undefined
          ? context.issues.find((i) => i.number === action.issueNumber)
          : undefined;
      const userComments = await fetchHumanComments(
        gitHubClient,
        sessionStore,
        pullRequest.number,
      );

      // Record the last-read comment timestamp so re-queue detection works.
      const latestCommentAt = userComments.reduce<string | undefined>(
        (latest, c) => (!latest || c.createdAt > latest ? c.createdAt : latest),
        undefined,
      );
      if (latestCommentAt && sessionStore.setLastReadCommentAt) {
        await sessionStore.setLastReadCommentAt(pullRequest.number, latestCommentAt);
      }

      const result = await claudeAgentClient.selfReview({
        owner: context.owner,
        repo: context.repo,
        pullRequestNumber: pullRequest.number,
        pullRequestTitle: pullRequest.title,
        pullRequestBody: pullRequest.body,
        headRefName: pullRequest.headRefName,
        baseRefName: pullRequest.baseRefName,
        ...(issue !== undefined && {
          issueNumber: issue.number,
          issueTitle: issue.title,
          issueBody: issue.body,
        }),
        userComments,
      });
      // The self-review succeeded — mark every comment it consumed as read.
      await markCommentsAsRead(gitHubClient, userComments);
      await sessionStore.createSession({
        issueNumber: action.issueNumber,
        pullRequestNumber: pullRequest.number,
        phase: "self-review",
        status: "completed",
        result: {
          madeChanges: result.madeChanges,
          pullRequestHeadSha: result.headSha,
        },
      });
      const reviewSummary = result.madeChanges
        ? "Reviewed code and pushed fixes."
        : "Reviewed code, no issues found.";
      // Explicitly acknowledge every human comment that was parsed and fed
      // into this self-review, so the human can confirm their feedback was
      // read. Each comment links back to itself and carries the agent's
      // narrative of how it was addressed (when the agent emitted one).
      const commentLines = [reviewSummary];
      if (userComments.length > 0) {
        const responsesByIndex = new Map(
          (result.commentResponses ?? []).map((r) => [r.index, r.response]),
        );
        commentLines.push("");
        userComments.forEach((c, i) => {
          const link = c.url ?? `#${pullRequest.number}`;
          const narrative = responsesByIndex.get(i + 1)?.trim();
          if (narrative) {
            commentLines.push(`I read and addressed the comment from @${c.author} (${link}): ${narrative}`);
          } else {
            commentLines.push(
              `I read the comment from @${c.author}: ${link} (no per-comment summary was produced).`,
            );
          }
        });
      }
      await postAndRecordComment(
        gitHubClient,
        sessionStore,
        pullRequest.number,
        commentLines.join("\n"),
      );
      return {};
    }

    case "address-failing-checks": {
      const pullRequest = findPullRequest(context, action.pullRequestNumber);
      const checksTimeoutMs = context.checksTimeoutMs ?? DEFAULT_CHECKS_TIMEOUT_MS;
      // Cancel this PR's stalled runs — still incomplete past the timeout —
      // so Claude doesn't try to diagnose a job that is never going to finish.
      // A run still inside the timeout is left alone: it is progressing, and a
      // fast-failing lint job is no reason to kill a long test suite mid-run.
      // Runs belonging to any other PR in the repository are never touched.
      const cancelledCount = await gitHubClient.cancelStalledWorkflowRunsForPullRequest({
        pullRequestNumber: pullRequest.number,
        headSha: pullRequest.headSha,
        headRefName: pullRequest.headRefName,
        runningLongerThanMs: checksTimeoutMs,
      });
      if (cancelledCount > 0) {
        const startedAt = pullRequest.pendingChecksStartedAt;
        const pendingMs = startedAt !== undefined ? Date.now() - Date.parse(startedAt) : undefined;
        const pendingDesc =
          pendingMs !== undefined
            ? (() => {
                const totalSecs = Math.floor(pendingMs / 1000);
                const m = Math.floor(totalSecs / 60);
                const s = totalSecs % 60;
                return m > 0 ? `${m}m ${s}s` : `${s}s`;
              })()
            : "unknown duration";
        const thresholdMin = Math.round(checksTimeoutMs / 60_000);
        console.log(
          `[shipyard] Cancelled ${cancelledCount} stalled workflow run(s) for PR #${pullRequest.number}: ` +
          `still running more than ${thresholdMin} minutes after they started ` +
          `(oldest incomplete check started ${pendingDesc} ago).`,
        );
      }
      const commentsReadAt = new Date().toISOString();
      const [failingChecks, userComments] = await Promise.all([
        gitHubClient.listFailingCheckRuns({
          pullRequestNumber: pullRequest.number,
          headSha: pullRequest.headSha,
          stalledAfterMs: checksTimeoutMs,
        }),
        fetchHumanComments(gitHubClient, sessionStore, pullRequest.number),
      ]);
      const update = await claudeAgentClient.addressFailingChecks({
        owner: context.owner,
        repo: context.repo,
        pullRequestNumber: pullRequest.number,
        headRefName: pullRequest.headRefName,
        baseRefName: pullRequest.baseRefName,
        failingChecks,
        userComments,
      });
      // The agent consumed the comments — mark them as read.
      await markCommentsAsRead(gitHubClient, userComments);
      const checksNoCommits = update.headSha === pullRequest.headSha;
      if (checksNoCommits) {
        console.warn(
          `[shipyard] WARNING: address-failing-checks on PR #${pullRequest.number} ` +
          `completed but the branch HEAD SHA did not change (${pullRequest.headSha}). ` +
          `Claude ran but pushed no new commits. ` +
          `Failing checks that were sent to Claude: ${failingChecks.map((c) => c.name).join(", ") || "(none)"}`,
        );
      }
      await sessionStore.createSession({
        issueNumber: action.issueNumber,
        pullRequestNumber: pullRequest.number,
        phase: "address-failing-checks",
        status: "completed",
        // Read by the planner: a fix that pushed nothing is not tried again on
        // the same commit, and the PR waits for a person.
        result: { pullRequestHeadSha: update.headSha, ...(checksNoCommits && { noCommitsPushed: true }) },
      });
      const checksComment = checksNoCommits
        ? "Investigated the failing CI checks and found nothing in the code to change. " +
          "Shipyard will not try again on this commit: push a commit or comment here to have it look again."
        : `Addressed failing CI checks and pushed a fix (${failingChecks.map((c) => c.name).join(", ") || "unknown checks"}).`;
      await postAndRecordComment(gitHubClient, sessionStore, pullRequest.number, checksComment);
      // The PR now waits for a person's comment (or a new commit): a comment
      // made after this try read the PR's comments takes it up again.
      if (checksNoCommits && sessionStore.setLastReadCommentAt) {
        await sessionStore.setLastReadCommentAt(pullRequest.number, commentsReadAt);
      }
      return { noCommitsPushed: checksNoCommits };
    }

    case "resolve-conflicts": {
      const pullRequest = findPullRequest(context, action.pullRequestNumber);
      const userComments = await fetchHumanComments(
        gitHubClient,
        sessionStore,
        pullRequest.number,
      );
      const update = await claudeAgentClient.resolveMergeConflicts({
        owner: context.owner,
        repo: context.repo,
        pullRequestNumber: pullRequest.number,
        headRefName: pullRequest.headRefName,
        baseRefName: pullRequest.baseRefName,
        userComments,
      });
      // The agent consumed the comments — mark them as read.
      await markCommentsAsRead(gitHubClient, userComments);
      const conflictsNoCommits = update.headSha === pullRequest.headSha;
      if (conflictsNoCommits) {
        console.warn(
          `[shipyard] WARNING: resolve-conflicts on PR #${pullRequest.number} ` +
          `completed but the branch HEAD SHA did not change (${pullRequest.headSha}). ` +
          `Claude ran but pushed no new commits.`,
        );
      }
      await sessionStore.createSession({
        issueNumber: action.issueNumber,
        pullRequestNumber: pullRequest.number,
        phase: "resolve-conflicts",
        status: "completed",
        result: { pullRequestHeadSha: update.headSha, ...(conflictsNoCommits && { noCommitsPushed: true }) },
      });
      const conflictsComment = conflictsNoCommits
        ? "Investigated merge conflicts; no changes were needed."
        : "Resolved merge conflicts and pushed updated branch.";
      await postAndRecordComment(gitHubClient, sessionStore, pullRequest.number, conflictsComment);
      return { noCommitsPushed: conflictsNoCommits };
    }

    case "squash-merge": {
      const pullRequest = findPullRequest(context, action.pullRequestNumber);
      const description = await claudeAgentClient.generateFinalDescription({
        owner: context.owner,
        repo: context.repo,
        pullRequestNumber: action.pullRequestNumber,
        pullRequestTitle: action.pullRequestTitle,
        pullRequestBody: action.pullRequestBody,
        headRefName: action.pullRequestHeadRefName,
        baseRefName: pullRequest.baseRefName,
        closingIssueNumbers: action.closingIssueNumbers,
      });

      const mergedBody = buildMergedPullRequestBody(description, action.closingIssueNumbers);

      await gitHubClient.updatePullRequestBody(action.pullRequestNumber, mergedBody);
      if (pullRequest.draft && gitHubClient.markPullRequestReadyForReview) {
        await gitHubClient.markPullRequestReadyForReview(action.pullRequestNumber);
      }
      try {
        await gitHubClient.squashMergePullRequest(
          action.pullRequestNumber,
          action.pullRequestTitle,
          mergedBody,
        );
      } catch (error) {
        if (error instanceof BaseBranchModifiedError) {
          // The base branch advanced since the PR was last updated — a nominal
          // part of the SDLC. Count prior rebase-needed sessions to guard
          // against an infinite loop; if we have already hit the limit, let
          // the error propagate as a genuine failure.
          const priorRebases = (context.agentSessions ?? []).filter(
            (s) =>
              s.pullRequestNumber === action.pullRequestNumber &&
              s.phase === "rebase-needed" &&
              s.status === "completed",
          ).length;
          if (priorRebases < MAX_REBASE_BEFORE_FAILURE) {
            console.log(
              `[shipyard] PR #${action.pullRequestNumber}: base branch was modified — ` +
              `recording rebase-needed (attempt ${priorRebases + 1}/${MAX_REBASE_BEFORE_FAILURE}).`,
            );
            await sessionStore.createSession({
              issueNumber: action.issueNumber,
              pullRequestNumber: action.pullRequestNumber,
              phase: "rebase-needed",
              status: "completed",
            });
            // The PR was not merged — signal the deferral so the caller does
            // not treat the issue as closed (no merge-grace, no "merged"
            // dashboard broadcast). The planner schedules the rebase next.
            return { mergeDeferred: true };
          }
          // Too many rebase cycles without the merge landing — the nominal
          // path does not converge, so kick out to failure: the action is
          // recorded as failed, backed off, and shown as an error (#40).
          console.warn(
            `[shipyard] PR #${action.pullRequestNumber}: base branch modified ${priorRebases} times ` +
            `consecutively without converging — treating as a merge failure.`,
          );
          throw new Error(
            `PR #${action.pullRequestNumber} is still behind its base branch after ` +
              `${priorRebases} rebase${priorRebases === 1 ? "" : "s"}; the merge does not converge.`,
            { cause: error },
          );
        }
        throw error;
      }

      await sessionStore.createSession({
        issueNumber: action.issueNumber,
        pullRequestNumber: action.pullRequestNumber,
        phase: "squash-merge",
        status: "completed",
        result: { pullRequestBody: mergedBody },
      });
      return {};
    }

    case "halt": {
      const onPullRequest = action.pullRequestNumber !== undefined;
      const body = haltComment(action.agentRuns, onPullRequest);
      if (action.pullRequestNumber !== undefined) {
        // Read from now on: a person's comment after this one resumes the PR.
        await sessionStore.setLastReadCommentAt?.(action.pullRequestNumber, new Date().toISOString());
        await postAndRecordComment(gitHubClient, sessionStore, action.pullRequestNumber, body);
      } else if (action.issueNumber !== undefined) {
        await postAndRecordComment(gitHubClient, sessionStore, action.issueNumber, body);
      }
      await sessionStore.createSession({
        issueNumber: action.issueNumber,
        ...(action.pullRequestNumber !== undefined && { pullRequestNumber: action.pullRequestNumber }),
        phase: "halted",
        status: "completed",
        result: {
          ...(action.pullRequestHeadSha !== undefined && { pullRequestHeadSha: action.pullRequestHeadSha }),
          agentRuns: action.agentRuns,
        },
      });
      return {};
    }

    case "request-review": {
      const pullRequest = findPullRequest(context, action.pullRequestNumber);

      // Capture the latest human comment timestamp before requesting review,
      // so we can detect new comments that arrive after this point.
      const userComments = await fetchHumanComments(
        gitHubClient,
        sessionStore,
        pullRequest.number,
      );
      const latestCommentAt = userComments.reduce<string | undefined>(
        (latest, c) => (!latest || c.createdAt > latest ? c.createdAt : latest),
        undefined,
      );
      // Use the current time as the last-read marker so any subsequent
      // comments are correctly identified as "new".
      const lastReadMarker = latestCommentAt ?? new Date().toISOString();
      if (sessionStore.setLastReadCommentAt) {
        await sessionStore.setLastReadCommentAt(pullRequest.number, lastReadMarker);
      }

      // Convert from draft to ready-for-review if needed.
      if (pullRequest.draft && gitHubClient.markPullRequestReadyForReview) {
        await gitHubClient.markPullRequestReadyForReview(pullRequest.number);
      }

      // Request review from the configured human reviewer(s).
      if (action.reviewers.length > 0 && gitHubClient.requestPullRequestReview) {
        await gitHubClient.requestPullRequestReview(pullRequest.number, action.reviewers);
      }

      // Move the issue to "In Review" in the project board.
      if (
        action.issueNumber !== undefined &&
        context.projectMode &&
        gitHubClient.moveIssueToProjectStatus
      ) {
        await gitHubClient.moveIssueToProjectStatus(
          context.projectMode.projectNumber,
          action.issueNumber,
          "In Review",
        );
      }

      await sessionStore.createSession({
        issueNumber: action.issueNumber,
        pullRequestNumber: pullRequest.number,
        phase: "request-review",
        status: "completed",
      });

      const reviewersText =
        action.reviewers.length > 0
          ? ` from ${action.reviewers.map((r) => `@${r}`).join(", ")}`
          : "";
      await postAndRecordComment(
        gitHubClient,
        sessionStore,
        pullRequest.number,
        `Automated self-review passed. Requesting human review${reviewersText}.`,
      );
      return {};
    }
  }
}
