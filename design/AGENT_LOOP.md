# Agent loop and PR lifecycle

This document describes the end-to-end loop that Shipyard runs against a GitHub repository, with Claude (the `claude` CLI / Claude Code) as the worker for every coding-agent step.

## Mental model

Think of Shipyard as a scheduler plus shepherd:

```text
schedule issue work → run Claude locally → open PR → self-review → fix → re-review → squash merge
```

Every pass through the loop is allowed to make progress. Every step is synchronous — Shipyard waits for Claude to finish before moving on. That means sessions only ever sit in `in_progress` state inside a single iteration; on the next iteration they will be either completed (the agent finished and the session was recorded) or failed (the previous process crashed mid-action).

Multiple independent engine loops run concurrently (up to `max_concurrency`). A planning mutex prevents two engines from double-booking the same issue or PR. A shared claim set prevents two engines from executing different actions against the same PR at the same time.

## Loop phases

### 1. Approve pending workflow runs

The loop first checks recent workflow runs for states that indicate maintainer approval is needed. When possible, it approves them through GitHub's workflow approval endpoint; when approval is not applicable, it reports the reason and continues. Only engine 0 runs this step (once per cycle, not once per engine).

### 2. Load repository snapshot

The snapshot includes:

- open issues (with labels, type, milestone, project status, and parent/child relationships),
- open pull requests (draft state, conflict status, CI check status, unresolved review comment count),
- PR-linked issue references from GitHub's closing reference API and PR text,
- PR review state against the current head SHA,
- local agent sessions.

### 3. Reconcile sessions

Every Claude action runs synchronously, so any `in_progress` session observed at the start of an iteration is a leftover from a previous Shipyard process that crashed mid-action. The reconciler marks each such session as `failed` so the planner can re-plan its work cleanly. Only engine 0 runs reconciliation.

### 4. Build a plan

The planner prefers shepherding existing PRs before starting more issues — this keeps the repository from accumulating unfinished work.

For PRs, the planner uses the session history for each PR to determine the next action.

For issues, the planner:

- sorts bugs first (GitHub Issue Type = "Bug"), then by milestone number, then by creation time,
- excludes issues already represented by open PRs or active sessions,
- excludes issues blocked by open blockers (via dependency phrases or parent/child),
- excludes issues labeled `manual`,
- in project mode: excludes issues whose project-board status is not "Ready",
- starts only as many as fit inside `max_concurrency`.

### 5. Execute actions

In dry-run mode, execution is skipped after printing the plan. In normal mode, actions call GitHub APIs, authenticated `git`, and the local `claude` CLI as needed. Each action records a completed session at the end.

## Pull-request lifecycle

```mermaid
flowchart TD
    START(["start-implementation"])
    IMPL["Claude implements issue in local checkout\nCommit + push branch"]
    OPEN_PR["Shipyard opens draft Pull Request"]

    CONFLICTS{"Merge\nconflicts?"}
    RESOLVE["resolve-conflicts\nClaude rebases + pushes"]

    CI{"CI checks\nstatus"}
    FIX_CI["address-failing-checks\nClaude reads logs + pushes fix"]

    REVIEW["self-review\nClaude reviews diff + comments"]
    REVIEW_RESULT{"Changes\npushed?"}

    PROJECT{"Project\nmode?"}

    REVIEW2["self-review (pass 2)\nClaude reviews diff + comments"]
    RESULT2{"Changes\npushed?"}

    SQUASH["squash-merge\nShipyard generates final PR body\nand squash-merges"]
    MERGED{"GitHub\naccepts?"}
    REBASE["rebase-needed (nominal)\nbase branch moved on"]
    STUCK(["Merge failure\n(rebases do not converge)"])
    DONE(["Issue auto-closed"])

    REQUEST["request-review\nShipyard marks PR ready-for-review\nrequests human review\nmoves issue → In Review"]
    HUMAN{"Human\naction"}

    START --> IMPL --> OPEN_PR
    OPEN_PR --> CONFLICTS
    CONFLICTS -->|Yes| RESOLVE --> CONFLICTS
    CONFLICTS -->|No| CI
    CI -->|"Failing or stuck > 10 min"| FIX_CI --> CI
    CI -->|Passing| REVIEW --> REVIEW_RESULT
    REVIEW_RESULT -->|"Yes — pushed fixes"| CI
    REVIEW_RESULT -->|"No — clean"| PROJECT
    PROJECT -->|Simple SDLC| REVIEW2 --> RESULT2
    RESULT2 -->|"Yes — pushed fixes"| CI
    RESULT2 -->|"No — second clean pass"| SQUASH --> MERGED
    MERGED -->|Merged| DONE
    MERGED -->|"Behind its base"| REBASE -->|"resolve-conflicts\nrebases"| CI
    MERGED -->|"Behind its base, 3 rebases on"| STUCK
    PROJECT -->|Project SDLC| REQUEST --> HUMAN
    HUMAN -->|"Draft / new comments /\nmoved back to Ready"| REVIEW
    HUMAN -->|"Approved & merged"| DONE
```

## Dependency syntax

Shipyard reads dependency hints directly from issue bodies:

- `blocked by #123`
- `depends on #123`
- `blocks #456`

The first two forms mark the current issue as blocked by another issue. The `blocks` form marks the referenced issue as blocked by the current issue.

Only open blockers prevent scheduling. Once a blocker closes, the dependent issue becomes eligible on the next loop.

### Parent and sub-issues

GitHub sub-issues are treated as dependencies automatically. A parent issue is blocked until all of its open sub-issues are resolved — no explicit dependency phrase is needed.

## Issue prioritization

Within eligible unblocked issues, the planner uses this priority order:

1. **Bug** (GitHub Issue Type = "Bug") — always first.
2. **Milestone** — earlier milestone number wins. An issue without a milestone sorts after all milestoned issues.
3. **Creation time** — older issues win within the same priority tier.

Milestones order the queue but never gate it — any eligible issue can start regardless of its milestone.

## The `manual` label

Issues and PRs labeled `manual` are opted out of automated work:

- **Issues** labeled `manual` are never picked up by the planner.
- **PRs** labeled `manual` receive no automated actions and do not count against `max_concurrency`.

Shipyard creates the `manual` label in the repository on startup if it does not already exist.

## The run limit: when Shipyard halts and waits for a person

Shipyard runs at most `MAX_AGENT_RUNS` (100) agent sessions on one piece of work (an issue and its PR), whatever they were for: implementing, self-reviewing, fixing checks or resolving conflicts, failed runs included (a run turned away by a Claude usage limit ran nothing, and does not count). Work that has not finished in a hundred runs will not finish in a hundred more. The no-progress rule for failing checks (`checksFixWouldRepeat`) catches the loop that ran outrightmental/mailbot#116 past 2,500 sessions; the limit is the backstop for every loop no rule foresaw.

At the limit, when the next step would run an agent, the planner plans `halt` instead, which runs no agent. A step that runs none (a squash-merge, a review request) still goes ahead, and a PR waiting on its checks or on a person stays waiting rather than halting. It posts one comment saying so and how to resume, and records a `halted` session. A halted PR plans nothing and holds no engine's worth of capacity. The dashboard draws the work as an error, and the inbox lists it as an alarm card whose button opens it on GitHub.

A person resumes it from GitHub. On a PR, they comment (the comment is handed to the next run) or push to its branch. On an issue with no PR, they comment on, edit or relabel the issue. The count starts again from the halt. Labelling it `manual` keeps Shipyard off it for good.

The session store keeps only its 200 most recent finished sessions, but never prunes what the limit is counted from: the latest `halted` session of every piece of work, and the latest 100 agent runs of every piece of work among those 200. Several loops at once still each reach the limit, and halted work stays halted however much else runs.

## Closing-reference behavior

The loop collects issue references from:

- GitHub's linked closing issues API,
- PR titles and bodies with phrases such as `fixes #123`, `closes #123`, `resolves #123`, `implements #123`, and `for #123`.

Every issue reference Shipyard writes is a closing one: `Closes #123`. GitHub has no `refs` keyword, so a `Refs #123` line links nothing and closes nothing — if a body Shipyard is about to publish carries `Refs #123` for an issue that PR closes, the reference is rewritten to `Closes #123`.

This holds for an incomplete implementation too: a run that is cut short still opens with `Closes #N`. What holds that PR back is its draft state and the "Incomplete" warning banner at the top of its body, not a reference GitHub would ignore.

Before merge, missing closing references are appended to the final PR body so GitHub can close the intended issues after the squash merge. If branch protection blocks the GitHub API squash merge, the loop surfaces that error; the API path does not perform the previous CLI administrator-bypass retry.

## Action model

The six orchestrator action types each record a session in the local store. The session phase name matches the action name except for `start-implementation`, which is stored as `implementation`:

| Action | What happens |
| --- | --- |
| `start-implementation` (session: `implementation`) | Claude implements the issue in a fresh checkout and pushes a branch. Shipyard opens a draft PR. In project mode, the issue moves to "In Progress". |
| `self-review` | Claude checks out the PR branch, reviews the diff against the base, and either pushes fixes or confirms the code is clean. Human PR comments are included as context. Shipyard posts a summary comment on the PR. |
| `address-failing-checks` | Shipyard fetches failing CI log excerpts. Claude reads them, pushes a fix, and Shipyard posts a comment. Checks count as stuck once one has run for more than 60 minutes (the repository's `checks_timeout_minutes`, when set), timed from when the check started rather than from the commit. Before Claude reads the logs, Shipyard cancels only this PR's own runs that have stalled past that limit. A suite that runs longer than a poll cycle finishes, and other PRs' CI is never touched. If Claude pushes nothing, Shipyard does not try again on that commit, and the PR waits for a person: the inbox and the PR's line say its checks need you. A new commit on the branch, or a comment on the PR from a person, starts another try. |
| `resolve-conflicts` | Claude rebases the PR branch on the base branch and resolves conflicts. Shipyard posts a comment. |
| `squash-merge` | Claude generates a final PR body from the branch commits and diff. Shipyard updates the PR body, promotes the draft to ready-for-review if needed, and squash-merges. |
| `request-review` | (Project SDLC, or a PR gated by the `review` label) Shipyard marks the PR ready-for-review, requests human review from configured reviewers, and moves the issue to "In Review" in project mode. |

One more phase is recorded without being an action: `approval`, written when a human presses **Approve** on a review-gated PR's card in the Dashboard's inbox. It tells the planner to carry on with the `squash-merge` the `review` label held back — on an engine cylinder like any other action, behind the same CI and conflict gate. Work done on the PR after the approval (fixing failing checks, resolving conflicts, re-reviewing after new comments or a return to draft) puts it back up for approval.

Another, `rebase-needed`, is the nominal path a merge takes when its base branch has moved on (#40). GitHub refuses the squash-merge ("Base branch was modified", or "not up to date with the base branch" under a rule requiring up-to-date branches), and that refusal is a routine step of the lifecycle, not an error: the `squash-merge` action records `rebase-needed` and returns normally, so no failure is recorded, no backoff starts and the dashboard shows no alarm. The planner answers it with `resolve-conflicts`, whatever the PR's checks say, which rebases the branch onto its base; the ordinary path — checks, self-review, `squash-merge` — then carries it to the merge. It exits two ways: **success**, when the rebased PR merges; and **failure**, once a PR has been refused for a stale base `MAX_REBASE_BEFORE_FAILURE` (3) times without merging, when the refusal is thrown as an ordinary merge failure (backoff, inbox alarm, red line). A rebase that cannot be done fails the `resolve-conflicts` action, which is reported like any other. Every other merge refusal — required reviews or checks, a base branch policy — stays a genuine error.

Each action is idempotent through session state. A later iteration observes what changed (new head SHA, clean review flag) and moves to the next phase instead of repeating completed work.

## Recommended operating style

- Keep issues crisp, scoped, and independently mergeable.
- Put real acceptance criteria in issue bodies.
- Use dependency phrases instead of relying on issue order alone.
- Start with `--dry-run --once` and a low `max_concurrency`.
- Let branch protection and CI define the normal merge gate; protected-branch merge failures surface directly from GitHub.
- Treat the generated final description as the permanent change record.

## Failure modes to watch

- **`claude` CLI not found / not authenticated**: install Claude Code and run `claude login` to authenticate with your Claude Code subscription.
- **Missing GitHub token / repository access**: add a PAT with access to the repository under `github_tokens` in `env.yaml`, and make sure the project's `github_token_name` (if set) names one of those entries.
- **No PR appears after start-implementation**: check the iteration log — Shipyard opens the PR itself via the REST API after Claude pushes, so an error from either step will surface in the action log.
- **Self-review loop repeats**: the planner only advances once two consecutive clean self-reviews are recorded against the current head SHA. If Claude keeps pushing changes, review the PR diff to understand what it is fixing.
- **Final description fails**: confirm `git`, `claude`, and the configured GitHub PAT are available locally.
- **Too much parallel work**: lower `max_concurrency`.
