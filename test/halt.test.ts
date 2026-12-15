import test from "node:test";
import assert from "node:assert/strict";

import { executeAction, haltComment, type ActionClaudeAgentClient, type ActionGitHubClient, type ActionSessionStore } from "../src/actions.js";
import { buildPlan, issueHalt, MAX_AGENT_RUNS, pullRequestHalt } from "../src/orchestrator.js";
import type { AgentSession, Issue, PullRequest, RepositorySnapshot } from "../src/types.js";

const at = (minute: number): string => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    number: 1,
    title: "Issue 1",
    body: "",
    state: "open",
    createdAt: at(0),
    updatedAt: at(0),
    type: null,
    labels: [],
    ...overrides,
  };
}

function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 10,
    title: "PR 10",
    body: "Closes #1",
    headSha: "head-a",
    headRefName: "branch",
    baseRefName: "main",
    createdAt: at(0),
    updatedAt: at(0),
    state: "open",
    draft: false,
    hasMergeConflicts: false,
    hasCleanReviewOnHead: false,
    unresolvedReviewCommentCount: 0,
    checksStatus: "failure",
    pendingChecksStartedAt: undefined,
    labels: [],
    closingIssueNumbers: [1],
    linkedIssueNumbers: [1],
    ...overrides,
  };
}

let nextId = 0;
type SessionOverrides = Omit<Partial<AgentSession>, "pullRequestNumber"> &
  Pick<AgentSession, "phase"> & { pullRequestNumber?: number | undefined };

/** A session on PR #10 for issue #1, unless `pullRequestNumber: undefined` says it has no PR. */
function session(overrides: SessionOverrides, minute: number): AgentSession {
  nextId += 1;
  const { pullRequestNumber, ...rest } = overrides;
  const pr = "pullRequestNumber" in overrides ? pullRequestNumber : 10;
  return {
    id: `s${nextId}`,
    issueNumber: 1,
    ...(pr !== undefined && { pullRequestNumber: pr }),
    status: "completed",
    createdAt: at(minute),
    updatedAt: at(minute),
    ...rest,
  };
}

function snapshot(pr: PullRequest | undefined, agentSessions: AgentSession[], issues = [issue()]): RepositorySnapshot {
  return { issues, pullRequests: pr ? [pr] : [], agentSessions };
}

/**
 * `count` failing-checks fixes, one a minute from minute 1, each of which
 * pushed a commit, so the no-progress rule never parks the PR: only the run
 * limit can stop it.
 */
function runs(count: number): AgentSession[] {
  return Array.from({ length: count }, (_, index) =>
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: `pushed-${index}` } }, index + 1),
  );
}

test("a PR is halted once it has taken MAX_AGENT_RUNS agent runs", () => {
  assert.equal(MAX_AGENT_RUNS, 100);
  const plan = buildPlan(snapshot(pullRequest(), runs(MAX_AGENT_RUNS)));
  assert.deepEqual(plan.actions, [
    { type: "halt", issueNumber: 1, pullRequestNumber: 10, pullRequestHeadSha: "head-a", agentRuns: MAX_AGENT_RUNS },
  ]);
});

test("a PR one run short of the limit is still worked", () => {
  assert.equal(buildPlan(snapshot(pullRequest(), runs(MAX_AGENT_RUNS - 1))).actions[0]?.type, "address-failing-checks");
});

test("every kind of agent run counts, failed ones included", () => {
  const phases = ["implementation", "self-review", "address-failing-checks", "resolve-conflicts"] as const;
  const mixed = Array.from({ length: MAX_AGENT_RUNS }, (_, index) =>
    session({ phase: phases[index % phases.length]!, status: index % 2 ? "failed" : "completed", result: { pullRequestHeadSha: `p${index}`, madeChanges: true } }, index + 1),
  );
  assert.equal(buildPlan(snapshot(pullRequest({ checksStatus: "success" }), mixed)).actions[0]?.type, "halt");
});

test("the limit comes before resolving conflicts", () => {
  assert.equal(buildPlan(snapshot(pullRequest({ hasMergeConflicts: true }), runs(MAX_AGENT_RUNS))).actions[0]?.type, "halt");
});

test("at the limit, a step that runs no agent still goes ahead instead of halting", () => {
  // Checks pass and the last two self-reviews were clean: the next step is the
  // squash-merge, which runs no agent, so the limit does not stand in its way.
  const sessions = [
    ...runs(MAX_AGENT_RUNS - 2),
    session({ phase: "self-review", result: { pullRequestHeadSha: "head-a", madeChanges: false } }, MAX_AGENT_RUNS + 1),
    session({ phase: "self-review", result: { pullRequestHeadSha: "head-a", madeChanges: false } }, MAX_AGENT_RUNS + 2),
  ];
  const plan = buildPlan(snapshot(pullRequest({ checksStatus: "success" }), sessions));
  assert.equal(plan.actions[0]?.type, "squash-merge");
});

test("at the limit, a PR waiting on its checks is left waiting, not halted", () => {
  const plan = buildPlan(
    snapshot(pullRequest({ checksStatus: "pending", pendingChecksStartedAt: new Date().toISOString() }), runs(MAX_AGENT_RUNS)),
  );
  assert.deepEqual(plan.actions, []);
});

test("a merged PR is never halted", () => {
  const sessions = [...runs(MAX_AGENT_RUNS), session({ phase: "squash-merge" }, 500)];
  assert.deepEqual(buildPlan(snapshot(pullRequest(), sessions)).actions, []);
});

test("a halted PR plans nothing, holds no capacity, and is reported halted", () => {
  const halt = session({ phase: "halted", result: { pullRequestHeadSha: "head-a", agentRuns: 100 } }, 200);
  const sessions = [...runs(MAX_AGENT_RUNS), halt];
  const pr = pullRequest();
  const plan = buildPlan(snapshot(pr, sessions, [issue(), issue({ number: 2, title: "Issue 2" })]), 1);
  assert.deepEqual(plan.actions, [{ type: "start-implementation", issueNumber: 2 }]);
  assert.deepEqual(pullRequestHalt(pr, { agentSessions: sessions }), { agentRuns: 100, haltedAt: halt.updatedAt });
});

test("a person's comment resumes a halted PR, with a fresh count of runs", () => {
  const sessions = [
    ...runs(MAX_AGENT_RUNS),
    session({ phase: "halted", result: { pullRequestHeadSha: "head-a", agentRuns: 100 } }, 200),
  ];
  const pr = pullRequest({ hasNewCommentsSinceLastRead: true });
  assert.equal(pullRequestHalt(pr, { agentSessions: sessions }), undefined);
  assert.equal(buildPlan(snapshot(pr, sessions)).actions[0]?.type, "address-failing-checks");
});

test("a push resumes a halted PR", () => {
  const sessions = [
    ...runs(MAX_AGENT_RUNS),
    session({ phase: "halted", result: { pullRequestHeadSha: "head-a", agentRuns: 100 } }, 200),
  ];
  assert.equal(buildPlan(snapshot(pullRequest({ headSha: "head-b" }), sessions)).actions[0]?.type, "address-failing-checks");
});

test("a resumed PR is halted again after another MAX_AGENT_RUNS", () => {
  const again = Array.from({ length: MAX_AGENT_RUNS }, (_, index) =>
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: `again-${index}` } }, 300 + index),
  );
  const sessions = [
    ...runs(MAX_AGENT_RUNS),
    session({ phase: "halted", result: { pullRequestHeadSha: "head-a", agentRuns: 100 } }, 200),
    ...again,
  ];
  assert.equal(buildPlan(snapshot(pullRequest({ headSha: "head-b" }), sessions)).actions[0]?.type, "halt");
});

test("a resumed PR whose next run failed stays resumed, not halted again", () => {
  // The person's comment was read by the run that failed, so it no longer
  // reads as new: the failed run itself says the PR was answered.
  const sessions = [
    ...runs(MAX_AGENT_RUNS),
    session({ phase: "halted", result: { pullRequestHeadSha: "head-a", agentRuns: 100 } }, 200),
    session({ phase: "self-review", status: "failed" }, 201),
  ];
  const pr = pullRequest();
  assert.equal(pullRequestHalt(pr, { agentSessions: sessions }), undefined);
  assert.equal(buildPlan(snapshot(pr, sessions)).actions[0]?.type, "address-failing-checks");
});

test("an implementation turned away by a usage limit does not count", () => {
  const sessions = Array.from({ length: MAX_AGENT_RUNS }, (_, index) =>
    session(
      { phase: "implementation", pullRequestNumber: undefined, status: "failed", ...(index === 0 && { result: { usageLimited: true } }) },
      index + 1,
    ),
  );
  assert.deepEqual(buildPlan(snapshot(undefined, sessions)).actions, [{ type: "start-implementation", issueNumber: 1 }]);
});

test("a manual PR is never reported halted", () => {
  const sessions = [session({ phase: "halted", result: { agentRuns: 100 } }, 2)];
  assert.equal(pullRequestHalt(pullRequest({ labels: ["manual"] }), { agentSessions: sessions }), undefined);
});

test("an issue with no PR is halted at the limit instead of implemented again", () => {
  const sessions = Array.from({ length: MAX_AGENT_RUNS }, (_, index) =>
    session({ phase: "implementation", pullRequestNumber: undefined, status: "failed" }, index + 1),
  );
  assert.deepEqual(buildPlan(snapshot(undefined, sessions)).actions, [
    { type: "halt", issueNumber: 1, pullRequestNumber: undefined, pullRequestHeadSha: undefined, agentRuns: MAX_AGENT_RUNS },
  ]);
});

test("a halted issue waits until a person touches it", () => {
  const sessions = [session({ phase: "halted", pullRequestNumber: undefined, result: { agentRuns: 100 } }, 5)];
  const untouched = issue({ updatedAt: at(4) });
  assert.deepEqual(buildPlan(snapshot(undefined, sessions, [untouched])).actions, []);
  assert.ok(issueHalt(untouched, { agentSessions: sessions }));
  const touched = issue({ updatedAt: at(6) });
  assert.deepEqual(buildPlan(snapshot(undefined, sessions, [touched])).actions, [{ type: "start-implementation", issueNumber: 1 }]);
  assert.equal(issueHalt(touched, { agentSessions: sessions }), undefined);
});

test("the halt comment says why and how to resume", () => {
  const body = haltComment(100, true);
  assert.match(body, /Halted: this needs a person/);
  assert.match(body, /100 agent sessions/);
  assert.match(body, /Comment here/);
  assert.match(haltComment(100, false), /Comment on this issue/);
});

/** Runs a self-review whose agent throws `error`, and returns the sessions it recorded. */
async function failedSelfReview(error: Error): Promise<Array<Parameters<ActionSessionStore["createSession"]>[0]>> {
  const recorded: Array<Parameters<ActionSessionStore["createSession"]>[0]> = [];
  const sessionStore = { createSession: async (input: (typeof recorded)[number]) => { recorded.push(input); } } as ActionSessionStore;
  const gitHubClient = { listPullRequestComments: async () => [] } as unknown as ActionGitHubClient;
  const claudeAgentClient = { selfReview: async () => { throw error; } } as unknown as ActionClaudeAgentClient;
  await assert.rejects(
    executeAction(
      gitHubClient,
      sessionStore,
      claudeAgentClient,
      { type: "self-review", issueNumber: 1, pullRequestNumber: 10, pullRequestHeadSha: "head-a" },
      false,
      { owner: "o", repo: "r", issues: [issue()], pullRequests: [pullRequest()] },
    ),
  );
  return recorded;
}

test("a PR agent run that fails is recorded failed, so it counts against the limit", async () => {
  assert.deepEqual(await failedSelfReview(new Error("push rejected")), [
    { issueNumber: 1, pullRequestNumber: 10, phase: "self-review", status: "failed" },
  ]);
});

test("a PR agent run held by a usage limit is not counted", async () => {
  assert.deepEqual(await failedSelfReview(new Error("Claude CLI usage limit reached")), []);
});

/** Runs an implementation whose agent throws `error`, and returns what its session was failed with. */
async function failedImplementation(error: Error): Promise<unknown[]> {
  const failed: unknown[] = [];
  const sessionStore = {
    createSession: async () => ({ id: "impl" }),
    failSession: async (_id: string, result?: unknown) => { failed.push(result); },
  } as unknown as ActionSessionStore;
  const gitHubClient = { getDefaultBranch: async () => "main" } as unknown as ActionGitHubClient;
  const claudeAgentClient = { implementIssue: async () => { throw error; } } as unknown as ActionClaudeAgentClient;
  await assert.rejects(
    executeAction(gitHubClient, sessionStore, claudeAgentClient, { type: "start-implementation", issueNumber: 1 }, false, {
      owner: "o",
      repo: "r",
      issues: [issue()],
      pullRequests: [],
    }),
  );
  return failed;
}

test("an implementation that fails is failed plainly, and one held by a usage limit is marked so it is not counted", async () => {
  assert.deepEqual(await failedImplementation(new Error("push rejected")), [undefined]);
  assert.deepEqual(await failedImplementation(new Error("Claude CLI usage limit reached")), [{ usageLimited: true }]);
});
