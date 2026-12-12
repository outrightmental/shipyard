import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type CheckoutState,
  describeRemovalOutcome,
  DiskSpaceHold,
  findUnassignedProjects,
  inspectProjectCheckouts,
  isHeadReachable,
  openWorkFromSnapshot,
  removeCheckout,
  runCheckoutReaper,
  selectCheckoutsToReap,
} from "../src/checkout-reaper.js";
import { issueClaimKey, pullRequestClaimKey, tryClaimFromPlan } from "../src/scheduler.js";
import type { OrchestratorAction, RepositorySnapshot } from "../src/types.js";

const HOUR = 3_600_000;
const GB = 1024 ** 3;
const NOW = 1_800_000_000_000;

function checkout(overrides: Partial<CheckoutState> & { name: string }): CheckoutState {
  const match = /^(issue|pr)-(\d+)$/.exec(overrides.name)!;
  return {
    repoKey: "acme/widgets",
    dir: `/checkouts/acme-widgets/${overrides.name}`,
    kind: match[1] as "issue" | "pr",
    number: Number(match[2]),
    open: true,
    claimed: false,
    lastUsedMs: NOW - HOUR,
    sizeBytes: 0,
    headReachable: true,
    retentionMs: 24 * HOUR,
    assigned: true,
    ...overrides,
  };
}

function names(selection: ReturnType<typeof selectCheckoutsToReap>): Array<[string, string]> {
  return selection.remove.map((r) => [r.checkout.name, r.reason]);
}

// ── selectCheckoutsToReap ────────────────────────────────────────────────────

test("a checkout whose issue is closed, or whose PR is merged or closed, is removed whatever its age", () => {
  const selection = selectCheckoutsToReap({
    checkouts: [
      checkout({ name: "issue-1", open: false, lastUsedMs: NOW - 60_000 }),
      checkout({ name: "pr-2", open: false, lastUsedMs: NOW }),
      checkout({ name: "issue-3", open: true }),
    ],
    freeBytes: 100 * GB,
    minFreeBytes: 10 * GB,
    nowMs: NOW,
  });
  assert.deepEqual(names(selection), [["issue-1", "closed"], ["pr-2", "closed"]]);
  assert.equal(selection.stillLow, false);
});

test("an open item whose state is unknown is never taken for closed", () => {
  const selection = selectCheckoutsToReap({
    checkouts: [checkout({ name: "issue-1", open: undefined })],
    freeBytes: 100 * GB,
    minFreeBytes: 10 * GB,
    nowMs: NOW,
  });
  assert.deepEqual(names(selection), []);
});

test("a checkout for open work is aged out once untouched for its project's retention period", () => {
  const selection = selectCheckoutsToReap({
    checkouts: [
      checkout({ name: "issue-1", lastUsedMs: NOW - 25 * HOUR }),
      checkout({ name: "issue-2", lastUsedMs: NOW - 23 * HOUR }),
      checkout({ name: "pr-3", lastUsedMs: NOW - 3 * HOUR, retentionMs: 2 * HOUR }),
    ],
    freeBytes: 100 * GB,
    minFreeBytes: 10 * GB,
    nowMs: NOW,
  });
  assert.deepEqual(names(selection), [["issue-1", "idle"], ["pr-3", "idle"]]);
});

test("a claimed checkout is never removed: not closed, not idle, not under disk pressure", () => {
  const selection = selectCheckoutsToReap({
    checkouts: [
      checkout({ name: "issue-1", claimed: true, open: false }),
      checkout({ name: "issue-2", claimed: true, lastUsedMs: NOW - 100 * HOUR }),
      checkout({ name: "pr-3", claimed: true, sizeBytes: 50 * GB }),
    ],
    freeBytes: 1 * GB,
    minFreeBytes: 10 * GB,
    nowMs: NOW,
  });
  assert.deepEqual(names(selection), []);
  assert.deepEqual(
    selection.kept.map((k) => [k.checkout.name, k.reason]),
    [["issue-1", "claimed"], ["issue-2", "claimed"], ["pr-3", "claimed"]],
  );
  assert.equal(selection.stillLow, true);
});

test("a checkout whose detached HEAD no ref reaches is kept, even when its work is closed", () => {
  const selection = selectCheckoutsToReap({
    checkouts: [
      checkout({ name: "pr-1", open: false, headReachable: false }),
      checkout({ name: "pr-2", headReachable: false, sizeBytes: 50 * GB, lastUsedMs: NOW - 100 * HOUR }),
    ],
    freeBytes: 1 * GB,
    minFreeBytes: 10 * GB,
    nowMs: NOW,
  });
  assert.deepEqual(names(selection), []);
  assert.deepEqual(
    selection.kept.map((k) => [k.checkout.name, k.reason]),
    [["pr-1", "unreachable-head"], ["pr-2", "unreachable-head"]],
  );
});

test("under disk pressure, idle checkouts are evicted least recently used first until there is room", () => {
  const selection = selectCheckoutsToReap({
    checkouts: [
      checkout({ name: "issue-1", lastUsedMs: NOW - 1 * HOUR, sizeBytes: 3 * GB }),
      checkout({ name: "issue-2", lastUsedMs: NOW - 5 * HOUR, sizeBytes: 3 * GB }),
      checkout({ name: "pr-3", lastUsedMs: NOW - 3 * HOUR, sizeBytes: 3 * GB }),
      checkout({ name: "pr-4", open: false, sizeBytes: 2 * GB }),
    ],
    freeBytes: 4 * GB,
    minFreeBytes: 10 * GB,
    nowMs: NOW,
  });
  // 4 free + 2 from the closed PR = 6; the oldest idle one brings it to 9,
  // the next to 12, and the most recently used is spared.
  assert.deepEqual(names(selection), [
    ["pr-4", "closed"],
    ["issue-2", "disk-pressure"],
    ["pr-3", "disk-pressure"],
  ]);
  assert.equal(selection.projectedFreeBytes, 12 * GB);
  assert.equal(selection.stillLow, false);
});

test("disk pressure that even evicting everything cannot relieve is reported as still low", () => {
  const selection = selectCheckoutsToReap({
    checkouts: [checkout({ name: "issue-1", sizeBytes: 1 * GB })],
    freeBytes: 2 * GB,
    minFreeBytes: 10 * GB,
    nowMs: NOW,
  });
  assert.deepEqual(names(selection), [["issue-1", "disk-pressure"]]);
  assert.equal(selection.stillLow, true);
});

test("a checkout of a repository no longer worked here goes once untouched for the retention period, and not for space before then", () => {
  const gone = { assigned: false, open: undefined };
  const selection = selectCheckoutsToReap({
    checkouts: [
      checkout({ name: "issue-1", ...gone, lastUsedMs: NOW - 25 * HOUR, sizeBytes: 1 * GB }),
      // Recently used: a second Shipyard process sharing the root may be working it.
      checkout({ name: "issue-2", ...gone, lastUsedMs: NOW - 2 * HOUR, sizeBytes: 50 * GB }),
      checkout({ name: "pr-3", ...gone, claimed: true, lastUsedMs: NOW - 100 * HOUR }),
      checkout({ name: "pr-4", ...gone, headReachable: false, lastUsedMs: NOW - 100 * HOUR }),
      checkout({ name: "pr-5", lastUsedMs: NOW - 3 * HOUR, sizeBytes: 3 * GB }),
    ],
    freeBytes: 1 * GB,
    minFreeBytes: 10 * GB,
    nowMs: NOW,
  });
  assert.deepEqual(names(selection), [["issue-1", "unassigned"], ["pr-5", "disk-pressure"]]);
  assert.deepEqual(
    selection.kept.map((k) => [k.checkout.name, k.reason]),
    [["pr-3", "claimed"], ["pr-4", "unreachable-head"]],
  );
  assert.equal(selection.stillLow, true);
});

test("no disk-pressure eviction when the floor is 0 or free space is unknown", () => {
  for (const [freeBytes, minFreeBytes] of [[1 * GB, 0], [undefined, 10 * GB]] as const) {
    const selection = selectCheckoutsToReap({
      checkouts: [checkout({ name: "issue-1", sizeBytes: 1 * GB })],
      freeBytes,
      minFreeBytes,
      nowMs: NOW,
    });
    assert.deepEqual(names(selection), []);
    assert.equal(selection.stillLow, false);
  }
});

// ── openWorkFromSnapshot ─────────────────────────────────────────────────────

test("a snapshot whose listing failed vouches for nothing, so no checkout looks finished", () => {
  const snapshot = {
    issues: [{ number: 5, state: "open" }],
    pullRequests: [],
    agentSessions: [],
    listingFailed: { issues: false, pullRequests: true },
  } as unknown as RepositorySnapshot;
  const work = openWorkFromSnapshot(snapshot);
  assert.deepEqual([...work.issueNumbers!], [5]);
  assert.equal(work.pullRequestNumbers, undefined);
  assert.deepEqual(openWorkFromSnapshot(null), { issueNumbers: undefined, pullRequestNumbers: undefined });
});

test("a checkout used since its project's snapshot began loading is not taken for closed", async (t) => {
  // The snapshot can be a whole cycle_minimum_seconds old, older if a later
  // load failed: an issue filed, or a PR an engine opened, since then is
  // missing from it without being closed.
  const root = await mkdtemp(join(tmpdir(), "shipyard-reaper-asof-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const canonicalDir = await makeCheckoutDirs(root, ["issue-1", "pr-2"]);
  const usedAt = (await stat(join(root, "acme-widgets", "pr-2"))).mtimeMs;
  const longAgo = new Date(usedAt - 2 * HOUR);
  await utimes(join(root, "acme-widgets", "issue-1"), longAgo, longAgo);

  const snapshot = { issues: [], pullRequests: [], agentSessions: [] } as unknown as RepositorySnapshot;
  const found = await inspectProjectCheckouts(
    {
      repoKey: "acme/widgets",
      canonicalDir,
      openWork: openWorkFromSnapshot(snapshot, usedAt - HOUR),
      retentionMs: 24 * HOUR,
    },
    new Set(),
  );
  assert.deepEqual(
    found.checkouts.map((c) => [c.name, c.open]),
    [["issue-1", false], ["pr-2", undefined]],
  );
});

// ── runCheckoutReaper ────────────────────────────────────────────────────────

async function makeCheckoutDirs(root: string, names: readonly string[]): Promise<string> {
  const canonicalDir = join(root, "acme-widgets", "_main");
  await mkdir(canonicalDir, { recursive: true });
  for (const name of names) {
    await mkdir(join(root, "acme-widgets", name), { recursive: true });
  }
  return canonicalDir;
}

test("the reaper removes finished checkouts, honours dry-run, and leaves claimed ones", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shipyard-reaper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const canonicalDir = await makeCheckoutDirs(root, ["issue-1", "issue-2", "pr-3"]);
  const project = {
    repoKey: "acme/widgets",
    canonicalDir,
    openWork: { issueNumbers: new Set([2]), pullRequestNumbers: new Set<number>() },
    retentionMs: 24 * HOUR,
  };
  const claimed = new Set([pullRequestClaimKey("acme/widgets", 3)]);

  for (const dryRun of [true, false]) {
    const removed: string[] = [];
    const report = await runCheckoutReaper({
      projects: [project],
      checkoutRootDir: root,
      minFreeBytes: 10 * GB,
      claimedActions: claimed,
      reservations: new Set(),
      dryRun,
      readFreeBytes: async () => 100 * GB,
      measureBytes: async () => 1024,
      remove: async (_canonical, dir) => { removed.push(dir); },
    });
    assert.deepEqual(
      report.outcomes.map((o) => [o.checkout.name, o.status]),
      [["issue-1", dryRun ? "would-remove" : "removed"]],
    );
    assert.deepEqual(removed, dryRun ? [] : [join(root, "acme-widgets", "issue-1")]);
    assert.equal(report.freedBytes, dryRun ? 0 : 1024);
  }
});

test("an engine cannot claim work while its checkout is being removed, and the reaper skips work claimed since it looked", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shipyard-reaper-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const canonicalDir = await makeCheckoutDirs(root, ["issue-1", "issue-2"]);
  const claimedActions = new Set<string>();
  const reservations = new Set<string>();
  const implement = (issueNumber: number) =>
    ({ type: "start-implementation", issueNumber }) as unknown as OrchestratorAction;

  let claimDuringRemoval: OrchestratorAction | null | undefined;
  const report = await runCheckoutReaper({
    projects: [{
      repoKey: "acme/widgets",
      canonicalDir,
      openWork: { issueNumbers: new Set(), pullRequestNumbers: new Set() },
      retentionMs: 24 * HOUR,
    }],
    checkoutRootDir: root,
    minFreeBytes: 0,
    claimedActions,
    reservations,
    dryRun: false,
    readFreeBytes: async () => 100 * GB,
    measureBytes: async (dir) => {
      // An engine claims issue 2 after the reaper inspected the checkouts but
      // before it got round to removing issue-2.
      if (dir.endsWith("issue-2")) claimedActions.add(issueClaimKey("acme/widgets", 2));
      return 0;
    },
    remove: async () => {
      // Mid-removal of issue-1: the planner passes it over.
      assert.equal(reservations.has(issueClaimKey("acme/widgets", 1)), true);
      claimDuringRemoval = tryClaimFromPlan(
        "acme/widgets", 5, [implement(1)], claimedActions, undefined, Date.now(), reservations,
      );
    },
  });

  assert.equal(claimDuringRemoval, null);
  assert.deepEqual(
    report.outcomes.map((o) => [o.checkout.name, o.status]),
    [["issue-1", "removed"], ["issue-2", "claimed"]],
  );
  assert.equal(reservations.size, 0, "reservations are released once removal is done");
  assert.notEqual(
    tryClaimFromPlan("acme/widgets", 5, [implement(1)], claimedActions, undefined, Date.now(), reservations),
    null,
  );
});

test("a disk still short after the pass is reported low, and the hold announces each change once", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shipyard-reaper-low-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const canonicalDir = await makeCheckoutDirs(root, ["issue-1"]);
  const report = await runCheckoutReaper({
    projects: [{
      repoKey: "acme/widgets",
      canonicalDir,
      openWork: { issueNumbers: new Set([1]), pullRequestNumbers: new Set() },
      retentionMs: 24 * HOUR,
    }],
    checkoutRootDir: root,
    minFreeBytes: 10 * GB,
    claimedActions: new Set(),
    reservations: new Set(),
    dryRun: false,
    readFreeBytes: async () => 1 * GB,
    measureBytes: async () => 1024,
    remove: async () => {},
  });
  assert.deepEqual(report.outcomes.map((o) => [o.checkout.name, o.reason]), [["issue-1", "disk-pressure"]]);
  assert.equal(report.low, true);

  const hold = new DiskSpaceHold();
  const reading = { path: root, freeBytes: 1 * GB, minFreeBytes: 10 * GB };
  assert.equal(hold.update(reading, true), "held");
  assert.equal(hold.update(reading, true), undefined);
  assert.notEqual(hold.active, undefined);
  assert.equal(hold.update(reading, false), "released");
  assert.equal(hold.active, undefined);
});

// ── real git ─────────────────────────────────────────────────────────────────

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

test("a worktree on a branch, or detached at a reachable commit, is reachable; one detached at its own commit is not", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shipyard-reaper-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const canonicalDir = join(root, "acme-widgets", "_main");
  await mkdir(canonicalDir, { recursive: true });
  git(canonicalDir, "init", "-b", "main");
  git(canonicalDir, "config", "user.name", "Test");
  git(canonicalDir, "config", "user.email", "test@example.com");
  await writeFile(join(canonicalDir, "README.md"), "# test\n");
  git(canonicalDir, "add", "README.md");
  git(canonicalDir, "commit", "-m", "initial");

  const onBranch = join(root, "acme-widgets", "issue-1");
  const detachedReachable = join(root, "acme-widgets", "pr-2");
  const detachedOwn = join(root, "acme-widgets", "pr-3");
  git(canonicalDir, "worktree", "add", "-b", "shipyard/issue-1", onBranch, "main");
  git(canonicalDir, "worktree", "add", "--detach", detachedReachable, "main");
  git(canonicalDir, "worktree", "add", "--detach", detachedOwn, "main");
  await writeFile(join(detachedOwn, "lost.txt"), "only here\n");
  git(detachedOwn, "add", "lost.txt");
  git(detachedOwn, "commit", "-m", "a commit no ref holds");

  assert.equal(await isHeadReachable(onBranch), true);
  assert.equal(await isHeadReachable(detachedReachable), true);
  assert.equal(await isHeadReachable(detachedOwn), false);

  const { checkouts } = await inspectProjectCheckouts(
    {
      repoKey: "acme/widgets",
      canonicalDir,
      openWork: { issueNumbers: new Set(), pullRequestNumbers: new Set() },
      retentionMs: 24 * HOUR,
    },
    new Set(),
  );
  assert.deepEqual(
    checkouts.map((c) => [c.name, c.open, c.headReachable]),
    [["issue-1", false, true], ["pr-2", false, true], ["pr-3", false, false]],
  );

  // Removal goes through git: the directory and its admin entry go, the branch stays.
  await removeCheckout(canonicalDir, onBranch);
  await assert.rejects(stat(onBranch));
  assert.equal(git(canonicalDir, "rev-parse", "--verify", "--quiet", "refs/heads/shipyard/issue-1") !== "", true);
  assert.equal(git(canonicalDir, "worktree", "list", "--porcelain").includes(onBranch), false);
});

// ── repositories no longer worked here ───────────────────────────────────────

async function backdate(paths: readonly string[], ageMs: number): Promise<void> {
  const then = new Date(Date.now() - ageMs);
  for (const path of paths) await utimes(path, then, then);
}

test("every directory under the root that is no project's is a repository no longer worked here", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shipyard-reaper-find-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worked = await makeCheckoutDirs(root, []);
  // The worked project's own directory, spelled as a filesystem that ignores case might give it back.
  await mkdir(join(root, "ACME-Widgets"), { recursive: true });
  // A clone whose origin names its repository, and a directory with no clone at all.
  const gadgets = join(root, "acme-gadgets", "_main");
  await mkdir(gadgets, { recursive: true });
  git(gadgets, "init", "-b", "main");
  git(gadgets, "remote", "add", "origin", "git@github.com:Acme/Gadgets.git");
  await mkdir(join(root, "acme-sprockets", "issue-1"), { recursive: true });
  await writeFile(join(root, "stray.txt"), "not a project\n");

  const found = await findUnassignedProjects({
    checkoutRootDir: root,
    projects: [{
      repoKey: "acme/widgets",
      canonicalDir: worked,
      openWork: { issueNumbers: undefined, pullRequestNumbers: undefined },
      retentionMs: HOUR,
    }],
    retentionMs: 24 * HOUR,
  });
  assert.deepEqual(
    found.map((p) => [p.repoKey, p.canonicalDir, p.assigned, p.retentionMs, p.openWork.issueNumbers]),
    [
      ["Acme/Gadgets", gadgets, false, 24 * HOUR, undefined],
      ["acme-sprockets", join(root, "acme-sprockets", "_main"), false, 24 * HOUR, undefined],
    ],
  );
  assert.deepEqual(await findUnassignedProjects({ checkoutRootDir: join(root, "missing"), projects: [], retentionMs: HOUR }), []);
});

test("the checkouts of a repository no longer worked here are removed once unused for the retention period, and its clone and branches are kept", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "shipyard-reaper-unassigned-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "checkouts");

  // A repository this member worked once, cloned as Shipyard clones one.
  const origin = join(base, "origin", "acme", "gadgets.git");
  await mkdir(origin, { recursive: true });
  git(origin, "init", "--bare", "-b", "main");
  const seed = join(base, "seed");
  await mkdir(seed);
  git(seed, "init", "-b", "main");
  git(seed, "config", "user.name", "Test");
  git(seed, "config", "user.email", "test@example.com");
  await writeFile(join(seed, "README.md"), "# gadgets\n");
  git(seed, "add", "README.md");
  git(seed, "commit", "-m", "initial");
  git(seed, "push", origin, "main");
  const projectDir = join(root, "acme-gadgets");
  const canonical = join(projectDir, "_main");
  await mkdir(projectDir, { recursive: true });
  git(projectDir, "clone", origin, canonical);
  git(canonical, "config", "user.name", "Test");
  git(canonical, "config", "user.email", "test@example.com");
  for (const name of ["issue-7", "pr-8", "issue-9"]) {
    git(canonical, "worktree", "add", "-b", `shipyard/${name}`, join(projectDir, name), "main");
  }
  // A commit that only the branch of the checkout about to go holds.
  await writeFile(join(projectDir, "issue-7", "work.txt"), "unpushed\n");
  git(join(projectDir, "issue-7"), "add", "work.txt");
  git(join(projectDir, "issue-7"), "commit", "-m", "work not yet pushed");
  const unpushed = git(join(projectDir, "issue-7"), "rev-parse", "HEAD");
  for (const name of ["issue-7", "issue-9"]) {
    const admin = join(canonical, ".git", "worktrees", name);
    await backdate([join(projectDir, name), join(admin, "index"), join(admin, "HEAD"), join(admin, "logs", "HEAD")], 48 * HOUR);
  }

  // The repository worked now, with an open issue's checkout.
  const widgets = await makeCheckoutDirs(root, ["issue-1"]);
  const project = {
    repoKey: "acme/widgets",
    canonicalDir: widgets,
    openWork: { issueNumbers: new Set([1]), pullRequestNumbers: new Set<number>() },
    retentionMs: 24 * HOUR,
  };
  const options = {
    projects: [project],
    checkoutRootDir: root,
    minFreeBytes: 10 * GB,
    // An engine still finishing issue 9 since the repository was assigned away holds its claim.
    claimedActions: new Set([issueClaimKey("acme/gadgets", 9)]),
    reservations: new Set<string>(),
    dryRun: false,
    readFreeBytes: async () => 100 * GB,
    measureBytes: async () => 1024,
  };

  // Not asked to look beyond the projects, the reaper does not.
  const before = await runCheckoutReaper(options);
  assert.equal(before.checkoutCount, 1);
  assert.deepEqual(before.outcomes, []);

  const nowMs = Date.now();
  const report = await runCheckoutReaper({ ...options, unassignedRetentionMs: 24 * HOUR, nowMs });
  assert.equal(report.checkoutCount, 4);
  assert.deepEqual(
    report.outcomes.map((o) => [o.checkout.repoKey, o.checkout.name, o.reason, o.status]),
    [["acme/gadgets", "issue-7", "unassigned", "removed"]],
  );
  assert.match(describeRemovalOutcome(report.outcomes[0]!, nowMs), /^removed checkout acme\/gadgets issue-7 — its repository is no longer worked here, and it has been unused for 2d \(keeps 24h\)/);
  await assert.rejects(stat(join(projectDir, "issue-7")));
  for (const kept of [join(projectDir, "pr-8"), join(projectDir, "issue-9"), canonical, join(root, "acme-widgets", "issue-1")]) {
    assert.equal((await stat(kept)).isDirectory(), true, `${kept} is kept`);
  }
  assert.equal(git(canonical, "rev-parse", "refs/heads/shipyard/issue-7"), unpushed);
  assert.equal(git(canonical, "worktree", "list", "--porcelain").includes(join(projectDir, "issue-7")), false);
});
