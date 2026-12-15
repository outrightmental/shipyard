import test from "node:test";
import assert from "node:assert/strict";

import { haltComment } from "../src/actions.js";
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

/** `count` agent runs that each pushed a commit, one a minute from minute 1. */
function runs(count: number): AgentSession[] {
  return Array.from({ length: count }, (_, index) =>
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: `pushed-${index}`, noCommitsPushed: false } }, index + 1),
  );
}

test("a PR is halted once it has taken MAX_AGENT_RUNS agent runs", () => {
  const plan = buildPlan(snapshot(pullRequest(), runs(MAX_AGENT_RUNS)));
  assert.deepEqual(plan.actions, [
    {
      type: "halt",
      issueNumber: 1,
      pullRequestNumber: 10,
      pullRequestHeadSha: "head-a",
      reason: "run-limit",
      agentRuns: MAX_AGENT_RUNS,
    },
  ]);
});

test("a PR one run short of the limit is still worked", () => {
  const plan = buildPlan(snapshot(pullRequest(), runs(MAX_AGENT_RUNS - 1)));
  assert.equal(plan.actions[0]?.type, "address-failing-checks");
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

test("failed runs count toward the limit", () => {
  const failed = runs(MAX_AGENT_RUNS).map((run) => ({ ...run, status: "failed" as const }));
  assert.equal(buildPlan(snapshot(pullRequest(), failed)).actions[0]?.type, "halt");
});

test("a fix that pushed nothing, on a commit whose checks still fail, halts at once", () => {
  const sessions = [
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: "head-a", noCommitsPushed: true } }, 1),
  ];
  const plan = buildPlan(snapshot(pullRequest(), sessions));
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0]?.type, "halt");
  assert.equal(plan.actions[0]?.type === "halt" && plan.actions[0].reason, "checks-unfixed");
});

test("a fix that pushed a commit whose checks fail again is tried again", () => {
  const sessions = [
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: "head-a", noCommitsPushed: false } }, 1),
  ];
  assert.equal(buildPlan(snapshot(pullRequest(), sessions)).actions[0]?.type, "address-failing-checks");
});

test("a conflict resolution that pushed nothing, with the conflicts still there, halts", () => {
  const sessions = [
    session({ phase: "resolve-conflicts", result: { pullRequestHeadSha: "head-a", noCommitsPushed: true } }, 1),
  ];
  const plan = buildPlan(snapshot(pullRequest({ hasMergeConflicts: true }), sessions));
  assert.equal(plan.actions[0]?.type === "halt" && plan.actions[0].reason, "conflicts-unresolved");
});

test("a halted PR plans nothing and is reported halted until a person answers", () => {
  const halt = session(
    { phase: "halted", result: { pullRequestHeadSha: "head-a", haltReason: "checks-unfixed", agentRuns: 1 } },
    2,
  );
  const sessions = [
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: "head-a", noCommitsPushed: true } }, 1),
    halt,
  ];
  const pr = pullRequest();
  const plan = buildPlan(snapshot(pr, sessions));
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(pullRequestHalt(pr, { agentSessions: sessions }), {
    reason: "checks-unfixed",
    agentRuns: 1,
    haltedAt: halt.updatedAt,
  });
});

test("a halted PR does not hold an engine's worth of capacity", () => {
  const sessions = [
    session({ phase: "halted", result: { pullRequestHeadSha: "head-a", haltReason: "run-limit", agentRuns: 100 } }, 2),
  ];
  const plan = buildPlan(snapshot(pullRequest(), sessions, [issue(), issue({ number: 2, title: "Issue 2" })]), 1);
  assert.deepEqual(plan.actions, [{ type: "start-implementation", issueNumber: 2 }]);
});

test("a person's comment resumes a halted PR, with a fresh count of runs", () => {
  const sessions = [
    ...runs(MAX_AGENT_RUNS),
    session({ phase: "halted", result: { pullRequestHeadSha: "head-a", haltReason: "run-limit", agentRuns: 100 } }, 200),
  ];
  const pr = pullRequest({ hasNewCommentsSinceLastRead: true });
  assert.equal(pullRequestHalt(pr, { agentSessions: sessions }), undefined);
  assert.equal(buildPlan(snapshot(pr, sessions)).actions[0]?.type, "address-failing-checks");
});

test("a push resumes a halted PR, and the no-progress rule does not re-halt it before it runs", () => {
  const sessions = [
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: "head-a", noCommitsPushed: true } }, 1),
    session({ phase: "halted", result: { pullRequestHeadSha: "head-a", haltReason: "checks-unfixed", agentRuns: 1 } }, 2),
  ];
  const pushed = pullRequest({ headSha: "head-b" });
  assert.equal(buildPlan(snapshot(pushed, sessions)).actions[0]?.type, "address-failing-checks");
  const commented = pullRequest({ hasNewCommentsSinceLastRead: true });
  assert.equal(buildPlan(snapshot(commented, sessions)).actions[0]?.type, "address-failing-checks");
});

test("after a resume, a fix that again pushes nothing halts again", () => {
  const sessions = [
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: "head-a", noCommitsPushed: true } }, 1),
    session({ phase: "halted", result: { pullRequestHeadSha: "head-a", haltReason: "checks-unfixed", agentRuns: 1 } }, 2),
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: "head-a", noCommitsPushed: true } }, 3),
  ];
  // The second fix read the comment that resumed the PR, so none is new now.
  const plan = buildPlan(snapshot(pullRequest(), sessions));
  assert.equal(plan.actions[0]?.type, "halt");
});

test("a person's comment after a fix that pushed nothing goes to one more run, not a halt", () => {
  const sessions = [
    session({ phase: "address-failing-checks", result: { pullRequestHeadSha: "head-a", noCommitsPushed: true } }, 1),
  ];
  const plan = buildPlan(snapshot(pullRequest({ hasNewCommentsSinceLastRead: true }), sessions));
  assert.equal(plan.actions[0]?.type, "address-failing-checks");
});

test("a manual PR is never reported halted", () => {
  const sessions = [session({ phase: "halted", result: { haltReason: "run-limit", agentRuns: 100 } }, 2)];
  assert.equal(pullRequestHalt(pullRequest({ labels: ["manual"] }), { agentSessions: sessions }), undefined);
});

test("an issue with no PR is halted at the limit instead of implemented again", () => {
  const sessions = runs(MAX_AGENT_RUNS).map(({ pullRequestNumber: _pr, ...run }) => ({ ...run, phase: "implementation" as const }));
  const plan = buildPlan(snapshot(undefined, sessions));
  assert.deepEqual(plan.actions, [
    {
      type: "halt",
      issueNumber: 1,
      pullRequestNumber: undefined,
      pullRequestHeadSha: undefined,
      reason: "run-limit",
      agentRuns: MAX_AGENT_RUNS,
    },
  ]);
});

test("a halted issue waits until a person touches it", () => {
  const sessions = [
    session({ phase: "halted", pullRequestNumber: undefined, result: { haltReason: "run-limit", agentRuns: 100 } }, 5),
  ];
  const untouched = issue({ updatedAt: at(4) });
  assert.deepEqual(buildPlan(snapshot(undefined, sessions, [untouched])).actions, []);
  assert.ok(issueHalt(untouched, { agentSessions: sessions }));
  const touched = issue({ updatedAt: at(6) });
  assert.deepEqual(buildPlan(snapshot(undefined, sessions, [touched])).actions, [
    { type: "start-implementation", issueNumber: 1 },
  ]);
  assert.equal(issueHalt(touched, { agentSessions: sessions }), undefined);
});

test("the halt comment says why and how to resume", () => {
  const body = haltComment("run-limit", 100, true);
  assert.match(body, /Halted: this needs a person/);
  assert.match(body, /100 agent sessions/);
  assert.match(body, /Comment here/);
  assert.match(haltComment("checks-unfixed", 3, true), /failing checks/);
});
