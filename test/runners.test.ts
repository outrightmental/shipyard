import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { APP_EVENTS, APP_PERMISSIONS } from "../src/platform/github-app.js";
import { defaultRunnerCount } from "../src/platform/fleet.js";
import { cachedEvents } from "../src/platform/relay.js";
import { jobTitle } from "../src/platform/runners.js";
import { tick } from "../src/platform/tick.js";
import { fleetNotices } from "../src/shared/notices.js";
import {
  parseRunnerName,
  runnerName,
  type ConsoleState,
  type FleetMember,
  type GitHubStatus,
  type MemberConfig,
} from "../src/shared/protocol.js";
import { call, connect, enrollMachine, pushedTo, testPlatform, type TestPlatform } from "./platform-helpers.js";

/**
 * Runner members (#55): a machine that runs the organization's GitHub Actions
 * jobs, and the jobs GitHub says its runners run, drawn as its engines.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const APP_PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const HOST = { hostname: "om-runner", platform: "linux", arch: "x64", osRelease: "6.8", node: "22.11.0", cpus: 16, totalMemoryMb: 32_000 };

interface FakeRunner { id: number; name: string; status: string; busy: boolean }

/** A GitHub with the app installed on acme, given what runner members need (unless told otherwise). */
function fakeGithub(t: TestPlatform, options: { runnerAccess?: boolean } = {}) {
  const granted = options.runnerAccess !== false;
  const tokens: Array<Record<string, unknown>> = [];
  const runners: FakeRunner[] = [];
  t.onFetch((url, init) => {
    if (url.endsWith("/app-manifests/the-code/conversions")) {
      return new Response(JSON.stringify({
        id: 4242, slug: "shipyard-acme", name: "shipyard-acme", html_url: "https://github.com/apps/shipyard-acme",
        client_id: "Iv1.abc", client_secret: "client-secret", webhook_secret: "hook-secret", pem: APP_PEM, owner: { login: "acme" },
      }), { status: 201 });
    }
    if (url.endsWith("/users/shipyard-acme%5Bbot%5D")) return { id: 777, login: "shipyard-acme[bot]" };
    if (url.includes("/app/installations?")) {
      return [{
        id: 99, account: { login: "acme" }, repository_selection: "all", html_url: "https://github.com/organizations/acme/settings/installations/99",
        permissions: granted ? { actions: "write", organization_self_hosted_runners: "write" } : { actions: "write" },
        events: granted ? ["workflow_job"] : [],
      }];
    }
    if (url.endsWith("/app/installations/99/access_tokens")) {
      const body = JSON.parse(init.body || "{}") as Record<string, unknown>;
      tokens.push(body);
      if (!granted && body["permissions"]) return new Response(JSON.stringify({ message: "permissions not granted" }), { status: 422 });
      return new Response(JSON.stringify({ token: `ghs_${tokens.length}`, expires_at: "2026-11-15T13:00:00Z" }), { status: 201 });
    }
    if (url.endsWith("/orgs/acme/actions/runners/registration-token") && init.method === "POST") {
      return new Response(JSON.stringify({ token: "AREG", expires_at: "2026-11-15T13:00:00Z" }), { status: 201 });
    }
    if (url.endsWith("/orgs/acme/actions/runners/remove-token") && init.method === "POST") {
      return new Response(JSON.stringify({ token: "AREM", expires_at: "2026-11-15T13:00:00Z" }), { status: 201 });
    }
    if (url.includes("/orgs/acme/actions/runners?")) return { total_count: runners.length, runners };
    return undefined;
  });
  return { tokens, runners };
}

async function connectGithub(t: TestPlatform): Promise<void> {
  const begun = await call(t, "POST", "/api/github/manifest", { org: "acme" });
  const done = await call(t, "POST", "/api/github/app", { code: "the-code", state: begun.body["state"] });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  await call(t, "POST", "/api/github/refresh");
}

async function state(t: TestPlatform): Promise<ConsoleState> {
  return (await call(t, "GET", "/api/state")).body as unknown as ConsoleState;
}

function hook(t: TestPlatform, payload: Record<string, unknown>, name = "workflow_job") {
  const raw = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", "hook-secret").update(raw).digest("hex")}`;
  return call(t, "POST", "/hooks/github", undefined, { raw, headers: { "x-github-event": name, "x-hub-signature-256": signature } });
}

/** A `workflow_job` webhook's payload, as GitHub sends it. */
function jobEvent(
  action: string,
  job: { id: number; runner?: string | null; labels?: string[]; conclusion?: string | null; started?: string; created?: string },
): Record<string, unknown> {
  return {
    action,
    repository: { full_name: "acme/widgets" },
    workflow_job: {
      id: job.id,
      run_id: 5000 + job.id,
      name: "test",
      workflow_name: "CI",
      head_branch: "main",
      html_url: `https://github.com/acme/widgets/actions/runs/${5000 + job.id}/job/${job.id}`,
      status: action === "completed" ? "completed" : action,
      conclusion: job.conclusion ?? null,
      labels: job.labels ?? ["om-ubuntu"],
      runner_name: job.runner ?? null,
      created_at: job.created ?? "2026-11-15T12:00:00Z",
      started_at: job.started ?? "2026-11-15T12:00:05Z",
    },
  };
}

async function enrollRunner(t: TestPlatform, name = "om-runner") {
  return enrollMachine(t, name, { kind: "runner", host: HOST });
}

// ── Who a runner is ──────────────────────────────────────────────────────────

test("a runner's name says whose it is and which, and nothing else reads as one", () => {
  assert.equal(runnerName("m_abc12", 3), "shipyard-m_abc12-3");
  assert.deepEqual(parseRunnerName("shipyard-m_abc12-3"), { memberId: "m_abc12", index: 3 });
  assert.equal(parseRunnerName("GitHub Actions 12"), null);
  assert.equal(parseRunnerName("shipyard-m_abc12-0"), null);
  assert.equal(parseRunnerName("shipyard-m_abc12-3-x"), null);
  assert.equal(parseRunnerName(undefined), null);
});

test("a machine starts with a runner per four threads and 4 GB, whichever is fewer, and at least one", () => {
  assert.equal(defaultRunnerCount({ cpus: 16, totalMemoryMb: 32_000 }), 4);
  assert.equal(defaultRunnerCount({ cpus: 32, totalMemoryMb: 16_384 }), 4);
  assert.equal(defaultRunnerCount({ cpus: 2, totalMemoryMb: 4_000 }), 1);
  assert.equal(defaultRunnerCount(null), 1);
});

test("a job's title is its workflow and its name, once when they are one", () => {
  assert.equal(jobTitle("CI", "test"), "CI · test");
  assert.equal(jobTitle("Deploy", "Deploy"), "Deploy");
  assert.equal(jobTitle("Deploy", "deploy"), "Deploy");
  assert.equal(jobTitle("", "build"), "build");
});

test("the app asks for the organization's runners and for job events", () => {
  assert.equal(APP_PERMISSIONS["organization_self_hosted_runners"], "write");
  assert.ok(APP_EVENTS.includes("workflow_job"));
});

// ── Enrolling, and what a runner is told ─────────────────────────────────────

test("a runner member enrolls as one, with as many runners as its machine carries, and is told where to register them", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  const runner = await enrollRunner(t);
  const enrolled = runner as unknown as { kind: string; maxConcurrency: number };
  assert.equal(enrolled.kind, "runner");
  assert.equal(enrolled.maxConcurrency, 4);

  const hello = await call(t, "POST", "/fleet/hello", { boot: "b1" }, { token: runner.token });
  const config = hello.body["config"] as MemberConfig;
  assert.equal(config.kind, "runner");
  assert.deepEqual(config.runner, { org: "acme", labels: ["om-ubuntu", "shipyard"], group: "Default" });
  assert.equal(config.maxConcurrency, 4);
  assert.deepEqual(config.repos, []);

  const member = (await state(t)).members.find((candidate) => candidate.id === runner.memberId)!;
  assert.equal(member.kind, "runner");
});

test("a coder is told it is one, and nothing of runners", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  const coder = await enrollMachine(t, "atlas");
  const config = (await call(t, "POST", "/fleet/hello", { boot: "b1" }, { token: coder.token })).body["config"] as MemberConfig;
  assert.equal(config.kind, "coder");
  assert.equal(config.runner, null);
  assert.equal((await call(t, "POST", "/fleet/runner-token", {}, { token: coder.token })).status, 403);
});

test("a runner member is minted registration and removal tokens as the app, for the organization's runners only", async () => {
  const t = testPlatform();
  const github = fakeGithub(t);
  await connectGithub(t);
  const runner = await enrollRunner(t);

  const registration = await call(t, "POST", "/fleet/runner-token", { kind: "registration" }, { token: runner.token });
  assert.equal(registration.status, 200, JSON.stringify(registration.body));
  assert.deepEqual([registration.body["token"], registration.body["org"]], ["AREG", "acme"]);
  // The app's token it was got with could do nothing else.
  assert.deepEqual(github.tokens.at(-1), { permissions: { organization_self_hosted_runners: "write" } });

  const removal = await call(t, "POST", "/fleet/runner-token", { kind: "remove" }, { token: runner.token });
  assert.equal(removal.body["token"], "AREM");
});

test("without the permission, a runner member is told what to put right", async () => {
  const t = testPlatform();
  fakeGithub(t, { runnerAccess: false });
  await connectGithub(t);
  const runner = await enrollRunner(t);
  const refused = await call(t, "POST", "/fleet/runner-token", { kind: "registration" }, { token: runner.token });
  assert.equal(refused.status, 502);
  assert.equal(refused.body["code"], "GITHUB_RUNNERS_NOT_ALLOWED");
  assert.match(String(refused.body["remedy"]), /Self-hosted runners/);
});

test("a runner member works no repository", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  const runner = await enrollRunner(t);
  const refused = await call(t, "PUT", "/api/repos/acme/widgets", { memberId: runner.memberId });
  assert.equal(refused.status, 409);
  assert.equal(refused.body["code"], "MEMBER_IS_RUNNER");
});

test("a coder enrolled again as a runner gives up its repositories and takes a runner's pool", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  const coder = await enrollMachine(t, "atlas", { host: HOST });
  await call(t, "PUT", "/api/repos/acme/widgets", { memberId: coder.memberId });
  const code = (await call(t, "POST", "/api/fleet/enroll-codes")).body["code"] as string;
  const again = await call(t, "POST", "/enroll", {
    code, kind: "runner", host: HOST, previous: { memberId: coder.memberId, token: coder.token },
  });
  assert.equal(again.body["reenrolled"], true);
  assert.equal(again.body["kind"], "runner");
  const after = await state(t);
  assert.equal(after.repos.find((repo) => repo.repo === "acme/widgets")?.memberId, null);
  assert.equal(after.members.find((member) => member.id === coder.memberId)?.maxConcurrency, 4);
});

// ── What its runners run ─────────────────────────────────────────────────────

test("a job on one of its runners is that cylinder's action, and goes idle when it ends", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  const runner = await enrollRunner(t);
  const name = runnerName(runner.memberId, 2);
  await connect(t, "console-1", { console: true });

  assert.equal((await hook(t, jobEvent("queued", { id: 1 }))).status, 202);
  assert.equal((await state(t)).runnerQueue?.waiting, 1);

  await hook(t, jobEvent("in_progress", { id: 1, runner: name }));
  let cached = await cachedEvents(t.p, runner.memberId);
  const start = cached.find((event) => event.type === "action-start")!;
  assert.equal(start.data["actionIndex"], 2);
  assert.equal(start.data["type"], "workflow-job");
  assert.equal(start.data["repo"], "acme/widgets");
  assert.equal(start.data["issueTitle"], "CI · test");
  assert.equal(start.data["startedAt"], Date.parse("2026-11-15T12:00:05Z"));
  assert.deepEqual(start.data["job"], {
    id: 1, runId: 5001, title: "CI · test", workflow: "CI", name: "test",
    url: "https://github.com/acme/widgets/actions/runs/5001/job/1", branch: "main",
  });
  assert.equal((await state(t)).runnerQueue?.waiting, 0);

  t.pushed.length = 0;
  await hook(t, jobEvent("completed", { id: 1, runner: name, conclusion: "failure" }));
  const pushed = pushedTo(t, "console-1").filter((message) => message["t"] === "events");
  const types = pushed.flatMap((message) => (message["events"] as Array<{ type: string }>).map((event) => event.type));
  assert.deepEqual(types, ["action-error", "engine-idle"]);
  cached = await cachedEvents(t.p, runner.memberId);
  assert.deepEqual(cached.map((event) => event.type), ["engine-idle"]);
  assert.equal(cached[0]!.data["engineIndex"], 1);
});

test("a job that ended well completes; one that was cancelled is no failure", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  const runner = await enrollRunner(t);
  const name = runnerName(runner.memberId, 1);
  await connect(t, "console-1", { console: true });
  for (const [id, conclusion] of [[10, "success"], [11, "cancelled"]] as const) {
    await hook(t, jobEvent("in_progress", { id, runner: name }));
    t.pushed.length = 0;
    await hook(t, jobEvent("completed", { id, runner: name, conclusion }));
    const types = pushedTo(t, "console-1").flatMap((message) => ((message["events"] as Array<{ type: string }> | undefined) ?? []).map((event) => event.type));
    assert.deepEqual(types, ["action-complete", "engine-idle"], conclusion);
  }
});

test("a start GitHub delivers after the job's end does not bring it back", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  const runner = await enrollRunner(t);
  const name = runnerName(runner.memberId, 1);
  await hook(t, jobEvent("completed", { id: 7, runner: name, conclusion: "success" }));
  await hook(t, jobEvent("in_progress", { id: 7, runner: name }));
  const cached = await cachedEvents(t.p, runner.memberId);
  assert.ok(!cached.some((event) => event.type === "action-start"));
});

test("jobs for other runners are not Shipyard's business", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  await enrollRunner(t);
  await hook(t, jobEvent("queued", { id: 20, labels: ["ubuntu-latest"] }));
  await hook(t, jobEvent("in_progress", { id: 20, labels: ["ubuntu-latest"], runner: "GitHub Actions 3" }));
  assert.equal((await state(t)).runnerQueue?.waiting, 0);
});

test("a runner member that starts again is told again what its runners are running", async () => {
  const t = testPlatform();
  fakeGithub(t);
  await connectGithub(t);
  const runner = await enrollRunner(t);
  await call(t, "POST", "/fleet/hello", { boot: "first" }, { token: runner.token });
  await hook(t, jobEvent("in_progress", { id: 30, runner: runnerName(runner.memberId, 3) }));

  await call(t, "POST", "/fleet/hello", { boot: "second" }, { token: runner.token });
  const cached = await cachedEvents(t.p, runner.memberId);
  const start = cached.find((event) => event.type === "action-start");
  assert.equal(start?.data["actionIndex"], 3);
});

test("the tick ends a job whose end was never delivered, once its runner is idle", async () => {
  const t = testPlatform();
  const github = fakeGithub(t);
  await connectGithub(t);
  const runner = await enrollRunner(t);
  const name = runnerName(runner.memberId, 1);
  await hook(t, jobEvent("in_progress", { id: 40, runner: name, started: "2026-11-15T12:00:00Z" }));
  github.runners.push({ id: 1, name, status: "online", busy: true });

  t.advance(10 * 60_000);
  await tick(t.p);
  assert.ok((await cachedEvents(t.p, runner.memberId)).some((event) => event.type === "action-start"), "busy: still running");

  github.runners[0]!.busy = false;
  await tick(t.p);
  const cached = await cachedEvents(t.p, runner.memberId);
  assert.deepEqual(cached.map((event) => event.type), ["engine-idle"]);
});

// ── What the console is told ─────────────────────────────────────────────────

function member(overrides: Partial<FleetMember>): FleetMember {
  return {
    id: "m_1", name: "om-runner", kind: "runner", status: "active", enrolledAt: "2026-11-15T11:00:00Z", enrolledBy: null,
    lastSeenAt: "2026-11-15T12:00:00Z", commit: null, host: null, maxConcurrency: 4, repos: [], notes: [], connected: true,
    ...overrides,
  };
}

const GITHUB: GitHubStatus = {
  connected: true,
  org: "acme",
  app: { id: 4242, slug: "shipyard-acme", name: "shipyard-acme", htmlUrl: "https://github.com/apps/shipyard-acme", installUrl: "" },
  installation: { id: 99, account: "acme", repositorySelection: "all", htmlUrl: "", runners: { permission: true, jobEvents: true } },
};

test("a runner member is never 'assigned nothing', and is said to be offline when it is", () => {
  const nowMs = Date.parse("2026-11-15T12:00:30Z");
  assert.deepEqual(fleetNotices({ members: [member({})], repos: [], github: GITHUB }, nowMs), []);
  const offline = fleetNotices({ members: [member({ lastSeenAt: "2026-11-15T11:00:00Z" })], repos: [], github: GITHUB }, nowMs);
  assert.deepEqual(offline.map((notice) => notice.kind), ["member-offline"]);
});

test("a job that has waited five minutes for a runner is a notice", () => {
  const queue = { label: "om-ubuntu", waiting: 2, oldestQueuedAt: "2026-11-15T12:00:00Z" };
  const fleet = { members: [member({ lastSeenAt: "2026-11-15T12:06:00Z" })], repos: [], github: GITHUB, runnerQueue: queue };
  assert.deepEqual(fleetNotices(fleet, Date.parse("2026-11-15T12:04:00Z")), []);
  assert.deepEqual(fleetNotices(fleet, Date.parse("2026-11-15T12:06:00Z")), [
    { kind: "runner-queue", label: "om-ubuntu", waiting: 2, oldestQueuedAt: "2026-11-15T12:00:00Z" },
  ]);
});

test("an app without what runner members need says so, once there is one", () => {
  const nowMs = Date.parse("2026-11-15T12:00:30Z");
  const lacking: GitHubStatus = { ...GITHUB, installation: { ...GITHUB.installation!, runners: { permission: false, jobEvents: true } } };
  assert.deepEqual(fleetNotices({ members: [member({ kind: "coder", repos: ["acme/a"] })], repos: [{ repo: "acme/a", memberId: "m_1", subscribedAt: "", subscribedBy: null, settings: {} }], github: lacking }, nowMs), []);
  assert.deepEqual(fleetNotices({ members: [member({})], repos: [], github: lacking }, nowMs), [{
    kind: "runner-access",
    missing: ["permission"],
    settingsUrl: "https://github.com/organizations/acme/settings/apps/shipyard-acme/permissions",
  }]);
});

// ── What the dashboard draws ─────────────────────────────────────────────────

test("a runner's job is drawn as a reactor: its title, its run's hue, its link, and gone when the runner is idle", async () => {
  const { dashboardReducer, initialState, initCylinders } = await import("../src/dashboard/store/dashboard-store.js");
  const { workViews } = await import("../src/dashboard/shared/work-view.js");
  const { engineViews } = await import("../src/dashboard/shared/engine-view.js");
  const { issueColor } = await import("../src/dashboard/shared/issue-colors.js");
  const at = "2026-11-15T12:00:05.000Z";
  let state = { ...initialState(), maxConcurrency: 2, cylinders: initCylinders(2) };
  const job = { id: 1, runId: 5001, title: "CI · test", workflow: "CI", name: "test", url: "https://github.com/acme/widgets/actions/runs/5001/job/1", branch: "main" };
  state = dashboardReducer(state, { type: "action-start", timestamp: at, data: {
    actionIndex: 2, totalActions: 2, type: "workflow-job", repo: "acme/widgets", issueTitle: job.title, startedAt: Date.parse(at), job,
  } });
  const nowMs = Date.parse(at) + 65_000;
  const [work] = workViews(state, nowMs);
  assert.ok(work);
  assert.equal(work.title, "CI · test");
  assert.equal(work.number, null);
  assert.equal(work.issueUrl, job.url);
  assert.equal(work.hue.hex, issueColor(5001).hex);
  assert.equal(work.engine?.index, 2);
  const engine = engineViews(state, nowMs)[1]!;
  assert.equal(engine.verb, "running");
  assert.equal(engine.clock, "1m 5s");

  state = dashboardReducer(state, { type: "engine-idle", timestamp: at, data: { engineIndex: 1, reason: "idle" } });
  assert.deepEqual(workViews(state, nowMs), []);
});
