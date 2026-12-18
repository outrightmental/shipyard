import test from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { DashboardServer, READ_ONLY_REASON } from "../src/dashboard-server.js";
import { EventEmitter, type DashboardEvent } from "../src/event-emitter.js";
import { ShipyardInbox } from "../src/dashboard/components/shipyard-inbox.js";
import { ApiError, errorLine, type Api } from "../src/dashboard/console/api.js";
import type { Auth } from "../src/dashboard/console/auth.js";
import { normalizeConfig } from "../src/dashboard/console/config.js";
import { noticeCard, sumFleet } from "../src/dashboard/console/fleet-merge.js";
import { claudeAccountView, enrollCommands, machineSpecs, memberStanding, REPO_DRAG_TYPE, reposShown, ShipyardFleet } from "../src/dashboard/console/fleet-page.js";
import { FleetStore } from "../src/dashboard/console/fleet-store.js";
import {
  forgetKeptRepositories,
  keepRepositories,
  KEPT_REPOSITORIES_KEY,
  readKeptRepositories,
  type KeptRepositories,
} from "../src/dashboard/console/kept-repositories.js";
import { AvailableList, hasEngineOverride, repoRows, ShipyardRepos, withoutEngineOverrides } from "../src/dashboard/console/repos-page.js";
import { memberOf, noticeCounts, pageOf } from "../src/dashboard/console/shipyard-app.js";
import { EFFORTS, withEngineDefault } from "../src/dashboard/console/engine-fields.js";
import { hitTest, layoutField, type HeaderNode } from "../src/dashboard/field/layout.js";
import { fieldModel } from "../src/dashboard/field/model.js";
import { buildInbox, inspect, memberPage } from "../src/dashboard/shared/inbox.js";
import { formatUptime, systemView, worstTone } from "../src/dashboard/shared/system-view.js";
import { workViews } from "../src/dashboard/shared/work-view.js";
import { dashboardReducer, DashboardStore, FAILURE_SHOW_MS, initialState, replayState } from "../src/dashboard/store/dashboard-store.js";
import type { DashboardState, LifecyclePair } from "../src/dashboard/store/types.js";
import { fleetNotices } from "../src/shared/notices.js";
import { CENTRAL_MEMBER_ID, type ConsoleState, type FleetMember, type GitHubStatus, type HostInfo, type SubscribedRepo } from "../src/shared/protocol.js";
import { isProcessKey, replayOp } from "../src/shared/replay-cache.js";
import { systemReadingOf } from "../src/shared/system.js";
import { click, findTemplate, findTemplates, flatten, makeEvent, paintField, stateWith, tokensPalette, triplet, type Template } from "./dashboard-helpers.js";

// The console (#3): Shipyard's dashboard as the sum of its fleet's, the
// burning section grouped by fleet member with each member's own usage in its
// heading, what the fleet has to say as cards in the inbox, and a fleet
// member's own screen, which shows and takes no decisions.

const NOW = Date.parse("2026-11-15T12:00:00Z");
const at = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString();

const GITHUB: GitHubStatus = {
  connected: true, org: "acme",
  app: { id: 1, slug: "shipyard-acme", name: "shipyard-acme", htmlUrl: "https://github.com/apps/shipyard-acme", installUrl: "https://github.com/apps/shipyard-acme/installations/new" },
  installation: { id: 9, account: "acme", repositorySelection: "selected", htmlUrl: "" },
};

function member(id: string, name: string, repos: string[], overrides: Partial<FleetMember> = {}): FleetMember {
  return {
    id, name, status: "active", enrolledAt: at(-86_400_000), enrolledBy: null, lastSeenAt: at(-5_000), commit: "abc1234",
    host: null, maxConcurrency: 2, repos, notes: [], claudeAccount: null, connected: true, ...overrides,
  };
}

const subscribed = (repo: string, memberId: string | null): SubscribedRepo =>
  ({ repo, memberId, subscribedAt: at(-86_400_000), subscribedBy: null, settings: {} });

function pair(issue: number, pr: number | null, overrides: Partial<LifecyclePair> = {}): LifecyclePair {
  return {
    issue: { number: issue, title: `Issue ${issue}`, state: "open" },
    pr: pr === null ? null : { number: pr, title: `PR ${pr}`, state: "open", draft: true, checksStatus: "success" },
    prPhase: pr === null ? "absent" : "active",
    ...overrides,
  };
}

const stamped = (type: string, data: Record<string, unknown> = {}) => makeEvent(type, data, at());

/** A member's own state: a pool of `engines`, the first of them running an action on `repo`. */
function memberState(repo: string, engines: number, options: { burning?: boolean; usedPercent?: number } = {}): DashboardState {
  let state = initialState();
  for (let i = 0; i < engines; i++) {
    state = dashboardReducer(state, stamped("iteration-start", { engineIndex: i, iterationNumber: 1, maxConcurrency: engines }));
  }
  state = dashboardReducer(state, stamped("lifecycle-update", { repo, pairs: [pair(7, 12), pair(8, null)] }));
  if (options.burning !== false) {
    state = dashboardReducer(state, stamped("action-start", {
      actionIndex: 1, totalActions: 1, type: "self-review", repo, issueNumber: 7, pullRequestNumber: 12, startedAt: NOW - 60_000,
    }));
  }
  state = dashboardReducer(state, stamped("usage-update", {
    status: "ok", window: "five_hour", usedPercent: options.usedPercent ?? 41, resetsAtMs: NOW + 2 * 3_600_000, fetchedAtMs: NOW,
  }));
  return state;
}

/** Two members, atlas on acme/widgets with two engines and borealis on acme/gadgets with three. */
function twoMembers(overrides: { borealis?: Partial<FleetMember>; states?: Map<string, DashboardState> } = {}) {
  const members = [member("m_a", "atlas", ["acme/widgets"]), member("m_b", "borealis", ["acme/gadgets"], { maxConcurrency: 3, ...overrides.borealis })];
  const states = overrides.states ?? new Map([
    ["m_a", memberState("acme/widgets", 2)],
    ["m_b", memberState("acme/gadgets", 3, { usedPercent: 93 })],
  ]);
  const fleet = { members, repos: [subscribed("acme/widgets", "m_a"), subscribed("acme/gadgets", "m_b")], github: GITHUB };
  return { fleet, states, sum: sumFleet({ fleet, states, connection: "connected", nowMs: NOW }) };
}

// ── The sum ──────────────────────────────────────────────────────────────────

test("the fleet's dashboard is the sum of its members': their engines side by side, each marked as its member's", () => {
  const { sum } = twoMembers();

  assert.equal(sum.cylinders.length, 5);
  assert.deepEqual(sum.cylinders.map((c) => [c.index, c.memberId, c.memberIndex, c.status]), [
    [1, "m_a", 1, "active"], [2, "m_a", 2, "idle"],
    [3, "m_b", 1, "active"], [4, "m_b", 2, "idle"], [5, "m_b", 3, "idle"],
  ]);
  // The repositories in the order of their names, whoever reported first.
  assert.deepEqual([...sum.lifecycleByRepo.keys()], ["acme/gadgets", "acme/widgets"]);
  assert.equal(sum.lastLifecyclePairs.length, 4);
  assert.deepEqual(sum.fleet?.map((crew) => [crew.id, crew.name, crew.online, crew.usage?.usedPercent, crew.repos]), [
    ["m_a", "atlas", true, 41, ["acme/widgets"]],
    ["m_b", "borealis", true, 93, ["acme/gadgets"]],
  ]);
  // What a pool's own dashboard says once is not one thing here: it is each member's.
  assert.equal(sum.usage, null);
  assert.equal(sum.hold, null);
  assert.equal(sum.shutdownRequested, false);
  assert.equal(sum.brand, "Shipyard");
  assert.equal(sum.title, "acme");
  assert.equal(sum.readOnly, false);
  assert.deepEqual(sum.notices, []);

  // Each engine is on its own member's work, never another's with the same number.
  const works = workViews(sum, NOW);
  const burning = works.filter((work) => work.engine !== null).map((work) => [work.repo, work.engine?.memberId]);
  assert.deepEqual(burning, [["acme/gadgets", "m_b"], ["acme/widgets", "m_a"]]);
});

test("a member that is not there keeps its heading, and its engines are left off the field until it is back", () => {
  const { sum } = twoMembers({ borealis: { lastSeenAt: at(-20 * 60_000), connected: false } });
  assert.deepEqual(sum.cylinders.map((c) => c.memberId), ["m_a", "m_a"]);
  assert.deepEqual(sum.fleet?.map((crew) => [crew.name, crew.online]), [["atlas", true], ["borealis", false]]);
  // Its work is still its repository's, and still on the field.
  assert.ok(sum.lifecycleByRepo.has("acme/gadgets"));
  assert.deepEqual(sum.notices.map((notice) => [notice.id, notice.accent]), [["member-offline:m_b", "alarm"]]);
  assert.match(sum.notices[0]!.line, /last heard from 20m/);

  const model = fieldModel(sum, NOW);
  assert.deepEqual(model.crews?.map((crew) => [crew.name, crew.engines, crew.note.tone]), [["atlas", 2, "plain"], ["borealis", 0, "down"]]);
  assert.match(model.crews![1]!.note.text, /^offline · last heard from 20m/);
});

test("a member speaks only for the repositories assigned to it, and the platform's reading fills in the ones that are no one's", () => {
  // atlas still holds a lifecycle for a repository that has since been taken from it.
  let atlas = memberState("acme/widgets", 2);
  atlas = dashboardReducer(atlas, stamped("lifecycle-update", { repo: "acme/moved", pairs: [pair(1, null)] }));
  let central = initialState();
  central = dashboardReducer(central, stamped("lifecycle-update", { repo: "acme/orphan", unassigned: true, pairs: [pair(3, 30), pair(4, null)] }));
  // The platform's reading of a repository a member now has gives way to the member's.
  central = dashboardReducer(central, stamped("lifecycle-update", { repo: "acme/widgets", unassigned: true, pairs: [pair(99, null)] }));

  const fleet = {
    members: [member("m_a", "atlas", ["acme/widgets"])],
    repos: [subscribed("acme/widgets", "m_a"), subscribed("acme/orphan", null)],
    github: GITHUB,
  };
  const sum = sumFleet({ fleet, states: new Map([["m_a", atlas], [CENTRAL_MEMBER_ID, central]]), connection: "connected", nowMs: NOW });

  assert.deepEqual([...sum.lifecycleByRepo.keys()], ["acme/orphan", "acme/widgets"]);
  assert.deepEqual(sum.lifecycleByRepo.get("acme/widgets")?.map((p) => p.issue?.number), [7, 8]);
  assert.deepEqual(sum.notices.map((notice) => notice.id), ["repo-unassigned:acme/orphan"]);

  // Unassigned work waits on an operator, whatever its checks are doing, and says so in a word.
  const orphan = workViews(sum, NOW).filter((work) => work.repo === "acme/orphan");
  assert.deepEqual(orphan.map((work) => [work.number, work.level, work.status.brief, work.status.signal]), [
    [3, "waiting", "unassigned", null],
    [4, "waiting", "unassigned", null],
  ]);
  assert.ok(orphan.every((work) => work.opacity < 1), "drawn dimmed, like anything waiting on someone else");
});

test("with no fleet and no GitHub the sum is empty, and says what to do first", () => {
  const fleet = { members: [], repos: [], github: { connected: false, org: null, app: null, installation: null } };
  const sum = sumFleet({ fleet, states: new Map(), connection: "connecting", nowMs: NOW });
  assert.deepEqual(sum.fleet, []);
  assert.equal(sum.cylinders.length, 0);
  assert.equal(sum.title, "Shipyard");
  assert.deepEqual(sum.notices.map((notice) => [notice.id, notice.action?.page]), [["github-not-connected", "repositories"], ["no-fleet", "fleet"]]);
  const model = fieldModel(sum, NOW);
  assert.deepEqual(model.crews, []);
  assert.equal(model.vitals.subtitle, "0 fleet members");
});

// ── The field: a group for each member ───────────────────────────────────────

test("the burning section is a group for each fleet member, headed by its name, its engines and its own Claude usage", () => {
  const { sum } = twoMembers();
  const painted = paintField(sum, { nowMs: NOW, viewport: { width: 1600, height: 1000 } });
  const { model, layout } = painted;

  assert.deepEqual(model.crews?.map((crew) => [crew.name, crew.burning, crew.engines, crew.usage.percentText]), [
    ["atlas", 1, 2, "41%"],
    ["borealis", 1, 3, "93%"],
  ]);

  const headers = layout.nodes.filter((node): node is HeaderNode => node.kind === "header");
  assert.deepEqual(headers.map((node) => [node.heads, node.crewId || node.repo, node.count, node.total]), [
    ["member", "m_a", 1, 2],
    ["member", "m_b", 1, 3],
    ["project", "acme/gadgets", 1, null],
    ["project", "acme/widgets", 1, null],
  ]);
  assert.ok(!headers.some((node) => node.heads === "burning"), "no one heading for every engine");

  // Every engine is drawn under its own member's heading, and above the next member's.
  const [atlasHead, borealisHead] = headers;
  const engineNodes = layout.nodes.filter((node) => node.kind === "engine");
  for (const node of engineNodes) {
    if (node.kind !== "engine") continue;
    const mine = node.engine.memberId === "m_a";
    assert.ok(mine ? node.rect.y > atlasHead!.rect.y && node.rect.y < borealisHead!.rect.y : node.rect.y > borealisHead!.rect.y,
      `engine ${node.engine.index} is under its own member's heading`);
  }
  assert.equal(engineNodes.length, 5);

  // The top of the field has no one gauge, cycle or countdown: each is a member's.
  assert.deepEqual(layout.hud.slots.map((slot) => slot.kind), []);

  // What is painted: each member's name, count and reading, in trim; borealis's nearly used-up window in red.
  const palette = tokensPalette();
  for (const text of ["ATLAS", "1/2", "CLAUDE 5H 41%", "BOREALIS", "1/3", "CLAUDE 5H 93%"]) {
    assert.ok(painted.texts.includes(text), `"${text}" is drawn`);
  }
  assert.equal(painted.texts.filter((text) => text.startsWith("RESETS IN 2H")).length, 2, "and when each member's window resets");
  assert.equal(painted.inkOf("CLAUDE 5H 41%")?.rgb, triplet(palette.trimBright));
  assert.equal(painted.inkOf("CLAUDE 5H 93%")?.rgb, triplet(palette.red));
  // Each ring says its engine's number in its own pool: both members have an engine 1.
  assert.equal(painted.texts.filter((text) => text === "ENGINE 1").length, 2);
  assert.ok(!painted.texts.includes("ENGINE 3"));
  // Under the title, what this is a dashboard of.
  assert.ok(painted.texts.some((text) => text === "SHIPYARD · 2 FLEET MEMBERS · 2 REPOSITORIES"), painted.texts.slice(0, 4).join(" | "));
});

test("a member's heading says what is holding it up in orange, and that it is not there in red", (t) => {
  // The store checks a hold against Date.now() as it arrives. The clock is held at NOW, so the hold below is
  // still ahead whenever this runs (it began failing on every machine once the real date passed NOW).
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const palette = tokensPalette();
  let held = memberState("acme/widgets", 2, { burning: false });
  held = dashboardReducer(held, stamped("work-hold", { kind: "claude-usage-limit", reason: "Claude usage limit", untilMs: NOW + 90 * 60_000 }));
  const states = new Map([["m_a", held], ["m_b", memberState("acme/gadgets", 3)]]);

  const { sum } = twoMembers({ states, borealis: { lastSeenAt: null, connected: false } });
  const painted = paintField(sum, { nowMs: NOW, viewport: { width: 1600, height: 1000 } });
  const [atlas, borealis] = painted.model.crews!;

  assert.equal(atlas!.note.tone, "held");
  assert.match(atlas!.note.text, /^waiting 1h 30m until .* for Claude usage limit$/);
  assert.equal(atlas!.usage.percentText, "LIMIT", "the gauge reads LIMIT while the limit holds its pool");
  assert.equal(painted.inkOf(atlas!.note.text)?.rgb, triplet(palette.orange));

  assert.deepEqual([borealis!.note.text, borealis!.note.tone], ["has not connected yet", "down"]);
  assert.equal(painted.inkOf("has not connected yet")?.rgb, triplet(palette.red));

  // A member with nothing to work on says so, and that is a hold too.
  const idle = sumFleet({
    fleet: { members: [member("m_a", "atlas", [])], repos: [], github: GITHUB },
    states: new Map([["m_a", memberState("acme/widgets", 2, { burning: false })]]),
    connection: "connected", nowMs: NOW,
  });
  assert.deepEqual(fieldModel(idle, NOW).crews?.map((crew) => [crew.note.text, crew.note.tone]), [["assigned no repositories", "held"]]);
});

test("a stopping member's heading says why it is stopping, using the reason from its shutdown-requested event", () => {
  const makeStoppingState = (reason?: string) => {
    let state = memberState("acme/widgets", 2, { burning: false });
    state = dashboardReducer(state, stamped("shutdown-requested", reason ? { reason } : {}));
    return state;
  };

  // No reason (operator Ctrl-C) → generic note.
  const noReason = sumFleet({
    fleet: { members: [member("m_a", "atlas", ["acme/widgets"])], repos: [], github: GITHUB },
    states: new Map([["m_a", makeStoppingState()]]),
    connection: "connected", nowMs: NOW,
  });
  const [noReasonCrew] = fieldModel(noReason, NOW).crews!;
  assert.equal(noReasonCrew!.note.tone, "held");
  assert.equal(noReasonCrew!.note.text, "finishing what is in flight, then stopping");

  // Self-upgrade → mentions the target commit.
  const updating = sumFleet({
    fleet: { members: [member("m_a", "atlas", ["acme/widgets"])], repos: [], github: GITHUB },
    states: new Map([["m_a", makeStoppingState("updating to abc1234")]]),
    connection: "connected", nowMs: NOW,
  });
  const [updatingCrew] = fieldModel(updating, NOW).crews!;
  assert.equal(updatingCrew!.note.tone, "held");
  assert.equal(updatingCrew!.note.text, "finishing what is in flight, then updating to abc1234");

  // Pool resize → mentions the restart.
  const resized = sumFleet({
    fleet: { members: [member("m_a", "atlas", ["acme/widgets"])], repos: [], github: GITHUB },
    states: new Map([["m_a", makeStoppingState("its engine pool was resized")]]),
    connection: "connected", nowMs: NOW,
  });
  const [resizedCrew] = fieldModel(resized, NOW).crews!;
  assert.equal(resizedCrew!.note.text, "finishing what is in flight, then restarting — engine pool resized");
});

test("a member's heading can be picked out, and says more about the member", () => {
  const { sum } = twoMembers();
  const model = fieldModel(sum, NOW);
  const layout = layoutField(model, { width: 1600, height: 1000, railWidth: 0, lampWidth: 0 });
  const header = layout.nodes.find((node): node is HeaderNode => node.kind === "header" && node.crewId === "m_b")!;
  const hit = hitTest(layout, layout.scroll.x + header.rect.x + 10, layout.scroll.y + header.rect.y + 10, 0);
  assert.equal(hit?.kind, "crew");
  assert.equal(hit?.kind === "crew" ? hit.id : null, "m_b");

  const works = workViews(sum, NOW);
  const said = inspect({ kind: "crew", id: "m_b" }, {
    works, engines: [], usageHeading: "", usageTitle: "", hold: null, crews: model.crews,
  });
  assert.equal(said?.eyebrow, "Fleet member");
  assert.equal(said?.title, "borealis");
  assert.deepEqual(said?.facts, ["1 of 3 engines burning"]);
  assert.match(said!.body.join(" "), /93% of the 5-hour window used/);
  assert.match(said!.body.join(" "), /Works acme\/gadgets\./);
  assert.equal(inspect({ kind: "crew", id: "m_gone" }, { works, engines: [], usageHeading: "", usageTitle: "", hold: null, crews: model.crews }), null);
});

test("a pool's own dashboard is drawn as it always was: one heading, one gauge along the top", () => {
  const state = stateWith([pair(7, 12)], "o/a");
  const painted = paintField(state, { nowMs: NOW });
  assert.equal(painted.model.crews, null);
  const headers = painted.layout.nodes.filter((node): node is HeaderNode => node.kind === "header");
  assert.deepEqual(headers.map((node) => node.heads), ["burning", "project"]);
  assert.ok(painted.layout.hud.slots.some((slot) => slot.kind === "usage"));
  assert.ok(painted.texts.includes("BURNING"));
});

// ── The inbox: what the fleet has to say ─────────────────────────────────────

test("what the fleet has to say is in the inbox, each with a button that goes where it is put right", () => {
  const fleet = {
    members: [member("m_a", "atlas", [])],
    repos: [subscribed("acme/orphan", null)],
    github: { ...GITHUB, installation: null },
  };
  const sum = sumFleet({ fleet, states: new Map(), connection: "connected", nowMs: NOW });
  const cards = buildInbox({
    works: workViews(sum, NOW), failures: [], keepAwake: "awake", notices: sum.notices,
    dismissed: new Set(), arrivals: new Map(), nowMs: NOW, failureShowMs: FAILURE_SHOW_MS,
  });

  assert.deepEqual(cards.map((card) => [card.id, card.source, card.accent, card.action?.type]), [
    ["fleet:github-not-installed", "fleet", "warning", "open"],
    ["fleet:member-unassigned:m_a", "fleet", "warning", "navigate"],
    ["fleet:repo-unassigned:acme/orphan", "fleet", "warning", "navigate"],
  ]);
  const install = cards[0]!.action;
  assert.equal(install?.type === "open" ? install.href : null, "https://github.com/apps/shipyard-acme/installations/new");
  assert.ok(cards.every((card) => !card.dismissible), "each stands until what it says is no longer so");

  // The button says where it goes, and the inbox passes that on for the console to act on.
  const inbox = new ShipyardInbox();
  Object.assign(inbox, { cards, multiProject: true, open: true });
  const heard: string[] = [];
  inbox.addEventListener("inbox-navigate", (event) => heard.push((event as CustomEvent<string>).detail));
  const template = inbox.render();
  const buttons = flatten(template).match(/Assign it[^<]*/g) ?? [];
  assert.equal(buttons.length, 2);
  const orphan = findTemplates(template, 'class="inbox-action open navigate"').find((button) => flatten(button).includes("acme/orphan"));
  click(orphan);
  assert.deepEqual(heard, ["repositories"]);
});

test("every notice becomes a card that says what is wrong and what it stops", () => {
  const notices = fleetNotices({
    members: [
      member("m_a", "atlas", ["acme/a"], { lastSeenAt: null }),
      member("m_b", "borealis", ["acme/b"], { notes: [{ code: "CLAUDE_AUTH", message: "its Claude login has lapsed: run claude login", at: at() }] }),
    ],
    repos: [subscribed("acme/a", "m_a"), subscribed("acme/b", "m_b")],
    github: GITHUB,
  }, NOW);
  const cards = notices.map((notice) => noticeCard(notice, NOW));
  // The member is named where a reader looks, whatever it is that is wrong with it.
  assert.deepEqual(cards.map((card) => [card.eyebrow, card.title, card.accent]), [
    ["Fleet member offline", "atlas", "alarm"],
    ["Fleet member needs attention", "borealis", "alarm"],
  ]);
  assert.match(cards[0]!.line, /has not connected since it was enrolled/);
  assert.deepEqual(cards[0]!.facts, ["acme/a"]);
  assert.match(cards[1]!.line, /^its Claude login has lapsed: run claude login — said by borealis itself/);
  // And its button goes to that member, not to the Fleet page as a whole.
  assert.deepEqual(cards.map((card) => card.action), [
    { label: "See atlas", hint: "Go to atlas on the Fleet page", page: "fleet?member=m_a" },
    { label: "See borealis", hint: "Go to borealis on the Fleet page", page: "fleet?member=m_b" },
  ]);
});

test("a member's disk too full for new work is a card naming that member, whose button goes to it", () => {
  const low = (free: number) => stamped("disk-space", { path: "/home/nck/.shipyard/checkouts", freeBytes: free * GB, minFreeBytes: 10 * GB, low: free < 10 });
  const states = new Map([
    ["m_a", dashboardReducer(memberState("acme/widgets", 2), low(40))],
    ["m_b", dashboardReducer(memberState("acme/gadgets", 3), low(4))],
  ]);
  const { sum } = twoMembers({ states });
  // Not one disk for the whole fleet: each member's is its own.
  assert.equal(sum.disk, null);
  assert.deepEqual(sum.fleet?.map((crew) => [crew.name, crew.disk?.low]), [["atlas", false], ["borealis", true]]);

  const cards = buildInbox({
    works: workViews(sum, NOW), failures: [], keepAwake: "awake", disk: sum.disk, crews: sum.fleet, notices: sum.notices,
    dismissed: new Set(), arrivals: new Map(), nowMs: NOW, failureShowMs: FAILURE_SHOW_MS,
  });
  assert.deepEqual(cards.map((card) => [card.id, card.source, card.eyebrow, card.title]), [
    ["disk:m_b", "disk", "Disk almost full", "borealis"],
  ]);
  const [card] = cards;
  assert.deepEqual(card!.facts, ["4 GB free", "needs 10 GB", "/home/nck/.shipyard/checkouts"]);
  assert.match(card!.line!.text, /new work is on hold on borealis/);
  assert.deepEqual(card!.action, { type: "navigate", page: "fleet?member=m_b", label: "See borealis", hint: "Go to borealis on the Fleet page" });

  // The button hands the console the member to go to.
  const inbox = new ShipyardInbox();
  Object.assign(inbox, { cards, multiProject: true, open: true });
  const heard: string[] = [];
  inbox.addEventListener("inbox-navigate", (event) => heard.push((event as CustomEvent<string>).detail));
  click(findTemplate(inbox.render(), 'class="inbox-action open navigate"'));
  assert.deepEqual(heard, ["fleet?member=m_b"]);

  // Two members short of space are two cards; one that is not there is said to be offline instead.
  const both = twoMembers({ states: new Map([
    ["m_a", dashboardReducer(memberState("acme/widgets", 2), low(2))],
    ["m_b", dashboardReducer(memberState("acme/gadgets", 3), low(4))],
  ]) }).sum;
  const ids = (s: DashboardState) => buildInbox({
    works: workViews(s, NOW), failures: [], keepAwake: "awake", disk: s.disk, crews: s.fleet, notices: s.notices,
    dismissed: new Set(), arrivals: new Map(), nowMs: NOW, failureShowMs: FAILURE_SHOW_MS,
  }).map((c) => c.id);
  assert.deepEqual(ids(both), ["disk:m_a", "disk:m_b"]);
  const away = twoMembers({
    borealis: { lastSeenAt: at(-20 * 60_000), connected: false },
    states: new Map([["m_b", dashboardReducer(memberState("acme/gadgets", 3), low(4))]]),
  }).sum;
  assert.deepEqual(ids(away), ["fleet:member-offline:m_b"]);
});

// ── A fleet member's own screen ──────────────────────────────────────────────

test("a fleet member's own screen shows what is waiting, with a notice instead of a button", () => {
  const parked = pair(1, 10, { prPhase: "review", approval: "awaiting-approval" });
  parked.pr!.draft = false;
  const state = stateWith([parked], "o/a", { readOnly: true, brand: "Shipyard" });
  const input = {
    works: workViews(state, NOW), failures: [], keepAwake: "awake" as const, dismissed: new Set<string>(),
    arrivals: new Map<string, number>(), nowMs: NOW, failureShowMs: FAILURE_SHOW_MS,
  };

  const [open] = buildInbox(input);
  assert.deepEqual(open?.action?.type === "approve" ? [open.action.label, open.action.disabled] : null, ["Approve", false]);

  const [shown] = buildInbox({ ...input, readOnly: true });
  assert.equal(shown?.id, open?.id, "the same card");
  assert.equal(shown?.eyebrow, "Approve to merge", "saying the same thing");
  assert.equal(shown?.action, null, "no button: decisions are made in Shipyard");
  assert.deepEqual(shown?.line, { text: "waiting for approval", tone: "plain" }, "a plain notice in its place");
});

test("a read-only store sends no Approve press, whatever asked it to", () => {
  const store = new DashboardStore();
  try {
    const sent: unknown[] = [];
    Object.assign(store, { _wsClient: { send: (message: unknown) => { sent.push(message); return true; }, close() {} } });
    Object.assign(store, { _state: { ...store.getState(), readOnly: true } });
    assert.equal(store.approvePullRequest({ repo: "o/a", pullRequestNumber: 10 }), false);
    assert.deepEqual(sent, []);
    assert.equal(store.getState().approvalPresses.size, 0);
  } finally {
    store.disconnect();
  }
});

test("a fleet member's dashboard server says it is read-only, and refuses a press that reaches it anyway", async (t) => {
  const port = 19_690;
  const emitter = new EventEmitter();
  const heard: string[] = [];
  emitter.subscribe((event) => { if (event.type === "pull-request-approve" || event.type === "cylinder-cancel") heard.push(event.type); });
  const server = new DashboardServer({
    port, host: "127.0.0.1", owner: "", repo: "", multiProject: true, projects: ["o/a"], eventEmitter: emitter,
    readOnly: true, brand: "Shipyard", dashboardTitle: "atlas",
  });
  await server.start();
  t.after(() => server.close());

  const described = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json() as Record<string, unknown>;
  assert.equal(described["readOnly"], true);
  assert.equal(described["brand"], "Shipyard");

  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
  const answers: DashboardEvent[] = [];
  socket.on("message", (data: Buffer) => { answers.push(JSON.parse(data.toString()) as DashboardEvent); });
  await new Promise<void>((resolve) => socket.once("open", resolve));
  socket.send(JSON.stringify({ type: "pull-request-approve-request", repo: "o/a", pullRequestNumber: 10 }));
  socket.send(JSON.stringify({ type: "cylinder-cancel-request", engineIndex: 0 }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  socket.close();

  assert.deepEqual(heard, [], "neither reaches the engine pool");
  // Only what answers the press: the server also tells its pages other things
  // as they happen (a stylesheet rebuilt beside it, for one), whenever they do.
  const refusals = answers.filter((event) => event.type === "pull-request-approval");
  assert.deepEqual(refusals.map((event) => [event.data["state"], event.data["reason"]]), [["refused", READ_ONLY_REASON]]);

  // The projects it is a dashboard of can change while it runs.
  server.setProjects(["o/a", "o/b"]);
  const after = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json() as Record<string, unknown>;
  assert.deepEqual(after["projects"], ["o/a", "o/b"]);
  assert.equal(after["multiProject"], true);
});

// ── A repository taken away ──────────────────────────────────────────────────

test("a repository taken away from a pool leaves its dashboard, with what was being followed about it", () => {
  let state = stateWith([pair(7, 12)], "o/a");
  state = dashboardReducer(state, stamped("lifecycle-update", { repo: "o/b", pairs: [pair(1, 2)] }));
  state = dashboardReducer(state, stamped("snapshot-update", { repo: "o/b", sessionCount: 2, issueCount: 1, prCount: 1 }));
  state = dashboardReducer(state, stamped("action-start", { actionIndex: 1, totalActions: 1, type: "self-review", repo: "o/b", pullRequestNumber: 2 }));
  state = dashboardReducer(state, stamped("action-error", { actionIndex: 1, totalActions: 1, repo: "o/b", error: "boom" }));
  assert.equal(state.failures.size, 1);

  const removed = dashboardReducer(state, stamped("project-removed", { repo: "o/b" }));
  assert.deepEqual([...removed.lifecycleByRepo.keys()], ["o/a"]);
  assert.deepEqual(removed.lastLifecyclePairs.map((p) => p.repo), ["o/a"]);
  assert.equal(removed.sessionCount, 0);
  assert.equal(removed.failures.size, 0);
  assert.match(removed.eventStream.at(-1)!.text, /o\/b is no longer assigned here/);
  // One it never had is nothing.
  assert.equal(dashboardReducer(removed, stamped("project-removed", { repo: "o/never" })), removed);
});

test("a state rebuilt from a replay keeps the presses and failures the replay cannot know of", () => {
  let previous = stateWith([pair(7, 12)], "o/a");
  previous = { ...previous, connection: "disconnected" };
  previous = dashboardReducer(previous, stamped("action-start", { actionIndex: 1, totalActions: 1, type: "self-review", repo: "o/a", pullRequestNumber: 12 }));
  previous = dashboardReducer(previous, stamped("action-error", { actionIndex: 1, totalActions: 1, repo: "o/a", error: "boom" }));
  const rebuilt = replayState(previous, [stamped("lifecycle-update", { repo: "o/a", pairs: [pair(7, 12)] })], (fresh) => { fresh.title = "atlas"; });
  assert.equal(rebuilt.connection, "disconnected", "the connection is the socket's to say");
  assert.equal(rebuilt.failures.size, 1);
  assert.equal(rebuilt.title, "atlas");
  assert.equal(rebuilt.lastLifecyclePairs.length, 1);
});

// ── The console's store ──────────────────────────────────────────────────────

/** A WebSocket the test drives: it opens when told to, and remembers what was sent up it. */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  constructor(readonly url: string) {
    super();
    FakeSocket.last = this;
  }
  send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
  open() { this.readyState = FakeSocket.OPEN; this.dispatchEvent(new Event("open")); }
  push(message: unknown) { this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(message) })); }
}

async function startedStore(t: { after: (fn: () => void) => void }, state: Partial<ConsoleState>) {
  const real = globalThis.WebSocket;
  (globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
  const reads: string[] = [];
  let answer: ConsoleState = {
    release: null, serverTimeMs: Date.now(), operator: { email: "operator@example.com" },
    members: [], repos: [], github: GITHUB, engineDefaults: {}, cached: {}, ...state,
  };
  const api = {
    get: async (path: string) => { reads.push(`GET ${path}`); return { ok: true, ...answer }; },
    post: async (path: string) => { reads.push(`POST ${path}`); return { ok: true }; },
  } as unknown as Api;
  const auth = { accessToken: async () => "the-token" } as unknown as Auth;
  const store = new FleetStore(api, auth, "wss://ws.shipyard.test");
  t.after(() => {
    store.stop();
    (globalThis as { WebSocket: unknown }).WebSocket = real;
  });
  store.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const socket = FakeSocket.last!;
  socket.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { store, socket, reads, setAnswer(next: Partial<ConsoleState>) { answer = { ...answer, ...next }; } };
}

test("the console's store reads the fleet, then follows every member's events down one socket", async (t) => {
  const atlas = member("m_a", "atlas", ["acme/widgets"], { lastSeenAt: new Date().toISOString() });
  const { store, socket, reads } = await startedStore(t, {
    members: [atlas],
    repos: [subscribed("acme/widgets", "m_a")],
    cached: { m_a: [makeEvent("lifecycle-update", { repo: "acme/widgets", pairs: [pair(7, 12)] })] },
  });

  assert.equal(socket.url, "wss://ws.shipyard.test?token=the-token");
  assert.deepEqual(reads, ["GET /state"]);
  assert.equal(store.view.loaded, true);
  assert.equal(store.view.connection, "connected");
  let sum = store.getState();
  assert.deepEqual([...sum.lifecycleByRepo.keys()], ["acme/widgets"]);
  // Its pool is the size it was configured at, before any of its engines has said so.
  assert.equal(sum.cylinders.length, 2);

  socket.push({ t: "events", member: "m_a", events: [
    makeEvent("action-start", { actionIndex: 1, totalActions: 1, type: "self-review", repo: "acme/widgets", issueNumber: 7, pullRequestNumber: 12 }),
    makeEvent("usage-update", { status: "ok", window: "seven_day", usedPercent: 12, fetchedAtMs: Date.now() }),
    makeEvent("system-update", machineReading({ cpu: 64 })),
  ] });
  sum = store.getState();
  assert.equal(sum.cylinders[0]?.status, "active");
  assert.equal(sum.fleet?.[0]?.usage?.usedPercent, 12);
  assert.equal(sum.fleet?.[0]?.system?.cpu.percent, 64);

  // The member started again: its engines forget; its work, its usage and its machine do not.
  socket.push({ t: "member-reset", member: "m_a" });
  sum = store.getState();
  assert.equal(sum.cylinders[0]?.status, "idle");
  assert.equal(sum.lastLifecyclePairs.length, 1);
  assert.equal(sum.fleet?.[0]?.usage?.usedPercent, 12);
  assert.equal(sum.fleet?.[0]?.system?.cpu.percent, 64);
});

test("an Approve press in the console goes up the socket, and is followed with the member whose repository it is", async (t) => {
  const parked = pair(1, 10, { prPhase: "review", approval: "awaiting-approval" });
  parked.pr!.draft = false;
  const atlas = member("m_a", "atlas", ["acme/widgets"], { lastSeenAt: new Date().toISOString() });
  const { store, socket } = await startedStore(t, {
    members: [atlas],
    repos: [subscribed("acme/widgets", "m_a")],
    cached: { m_a: [makeEvent("lifecycle-update", { repo: "acme/widgets", pairs: [parked] })] },
  });

  assert.equal(store.approvePullRequest({ repo: "acme/widgets", pullRequestNumber: 10 }), true);
  assert.deepEqual(socket.sent, [{ t: "approve", repo: "acme/widgets", pullRequestNumber: 10 }]);
  assert.equal(store.hasPress({ repo: "acme/widgets", pullRequestNumber: 10 }), true);

  // The member's answer arrives as one of its own events, and the card follows it.
  socket.push({ t: "events", member: "m_a", events: [
    makeEvent("pull-request-approval", { repo: "acme/widgets", pullRequestNumber: 10, requestedAt: new Date().toISOString(), state: "approved" }),
  ] });
  const work = workViews(store.getState(), Date.now()).find((candidate) => candidate.pair.pr?.number === 10)!;
  assert.equal(work.approval.approved, true);
  assert.equal(work.status.signal, "approved");
});

test("when the fleet changes the store reads it again, once, and what happens meanwhile is not lost", async (t) => {
  const atlas = member("m_a", "atlas", ["acme/widgets"], { lastSeenAt: new Date().toISOString() });
  const { store, socket, reads, setAnswer } = await startedStore(t, { members: [atlas], repos: [subscribed("acme/widgets", "m_a")] });

  setAnswer({ members: [atlas, member("m_b", "borealis", [], { lastSeenAt: new Date().toISOString() })] });
  socket.push({ t: "changed" });
  socket.push({ t: "changed" });
  socket.push({ t: "changed" });
  // However long the machine running this takes to get to it: wait for the read, then for any more to have shown.
  const deadline = Date.now() + 5_000;
  while (reads.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(reads, ["GET /state", "GET /state"], "three in a row are one read");
  assert.deepEqual(store.view.members.map((m) => m.name), ["atlas", "borealis"]);
  assert.deepEqual(store.getState().notices.map((notice) => notice.id), ["member-unassigned:m_b"]);
});

test("a member the platform goes on hearing from stays online in a console that has not read the fleet again", async (t) => {
  // Read just now, when the member had last been heard from seventy seconds before: five from being called offline.
  const readAt = Date.now();
  const atlas = member("m_a", "atlas", ["acme/widgets"], { lastSeenAt: new Date(readAt - 70_000).toISOString(), commit: null });
  const { store, socket, reads } = await startedStore(t, { members: [atlas], repos: [subscribed("acme/widgets", "m_a")] });
  const standing = (afterMs: number) => memberStanding(store.view.members[0]!, null, readAt + afterMs).word;
  assert.equal(standing(0), "online");
  assert.equal(standing(60_000), "offline", "as it would be called a minute on, were nothing more heard");

  // The platform hears from it, and says so. Nothing about the fleet changed, so nothing is read again.
  const heardAt = new Date(readAt + 1_000).toISOString();
  socket.push({ t: "seen", member: "m_a", at: heardAt });
  assert.equal(store.view.members[0]!.lastSeenAt, heardAt);
  assert.equal(standing(60_000), "online");
  assert.equal(store.getState().fleet?.[0]?.online, true);
  assert.equal(store.getState().fleet?.[0]?.lastSeenAtMs, Date.parse(heardAt));
  assert.deepEqual(store.getState().notices.map((notice) => notice.id), []);
  assert.deepEqual(reads, ["GET /state"]);

  // What arrives out of order never takes it back, and what is said of a member it does not know is let go.
  socket.push({ t: "seen", member: "m_a", at: new Date(readAt - 30_000).toISOString() });
  socket.push({ t: "seen", member: "m_zz", at: heardAt });
  socket.push({ t: "seen", member: "m_a", at: "not a time" });
  assert.equal(store.view.members[0]!.lastSeenAt, heardAt);
  assert.deepEqual(store.view.members.map((m) => m.id), ["m_a"]);
});

test("the offline card clears the instant the platform hears from the member again, by seen or by events", async (t) => {
  // The member was last heard from 90 seconds ago: already past the offline threshold.
  const readAt = Date.now();
  const atlas = member("m_a", "atlas", ["acme/widgets"], { lastSeenAt: new Date(readAt - 90_000).toISOString() });

  // ── via a `seen` push ──────────────────────────────────────────────────────
  const { store: s1, socket: sock1 } = await startedStore(t, { members: [atlas], repos: [subscribed("acme/widgets", "m_a")] });
  assert.deepEqual(s1.getState().notices.map((n) => n.id), ["member-offline:m_a"], "offline before the platform is heard from again");

  sock1.push({ t: "seen", member: "m_a", at: new Date(readAt + 1_000).toISOString() });
  assert.deepEqual(s1.getState().notices.map((n) => n.id), [], "seen push clears the offline card at once");
  assert.equal(s1.getState().fleet?.[0]?.online, true);

  // ── via an `events` push ───────────────────────────────────────────────────
  const { store: s2, socket: sock2 } = await startedStore(t, { members: [atlas], repos: [subscribed("acme/widgets", "m_a")] });
  assert.deepEqual(s2.getState().notices.map((n) => n.id), ["member-offline:m_a"]);

  const eventAt = new Date(readAt + 1_000).toISOString();
  sock2.push({ t: "events", member: "m_a", events: [
    makeEvent("iteration-start", { engineIndex: 0, iterationNumber: 1, maxConcurrency: 2 }, eventAt),
  ] });
  assert.deepEqual(s2.getState().notices.map((n) => n.id), [], "events push also clears the offline card at once");
  assert.equal(s2.getState().fleet?.[0]?.online, true);
  assert.equal(s2.view.members[0]!.lastSeenAt, eventAt, "lastSeenAt advanced from the event timestamp");
});

test("what is heard of a member while the fleet is being read is kept for the reading, not lost under it", async (t) => {
  const readAt = Date.now();
  const atlas = member("m_a", "atlas", ["acme/widgets"], { lastSeenAt: new Date(readAt - 20_000).toISOString() });
  const { store, socket, reads } = await startedStore(t, { members: [atlas], repos: [subscribed("acme/widgets", "m_a")] });

  // The fleet changed; while the console reads it again the member is heard from. The reading is of a moment before.
  const heardAt = new Date(readAt + 2_000).toISOString();
  const read = store.refresh();
  socket.push({ t: "seen", member: "m_a", at: heardAt });
  await read;
  assert.deepEqual(reads, ["GET /state", "GET /state"]);
  assert.equal(store.view.members[0]!.lastSeenAt, heardAt);
});

// ── The console's own logic ──────────────────────────────────────────────────

test("an address names a page, and anything else is the dashboard", () => {
  assert.equal(pageOf(""), "dashboard");
  assert.equal(pageOf("#/"), "dashboard");
  assert.equal(pageOf("#/fleet"), "fleet");
  assert.equal(pageOf("#/repositories?x=1"), "repositories");
  assert.equal(pageOf("#/settings"), "settings");
  assert.equal(pageOf("#/nonsense"), "dashboard");
  // Anything that is not a console route is the dashboard.
  assert.equal(pageOf("#state=abc"), "dashboard");
});

test("an address can point at one fleet member, which is where a card about it goes", () => {
  assert.equal(memberPage("m_a"), "fleet?member=m_a");
  assert.equal(pageOf(`#/${memberPage("m_a")}`), "fleet");
  assert.equal(memberOf(`#/${memberPage("m_a")}`), "m_a");
  assert.equal(memberOf(`#/${memberPage("m a&b")}`), "m a&b");
  assert.equal(memberOf("#/fleet"), null);
  assert.equal(memberOf("#/fleet?member="), null);
  assert.equal(memberOf(""), null);
});

test("the menu counts each notice on the page where it is put right", () => {
  const counts = noticeCounts([
    { kind: "github-not-connected" },
    { kind: "no-fleet" },
    { kind: "repo-unassigned", repo: "acme/a" },
    { kind: "member-unassigned", memberId: "m_a", name: "atlas" },
    { kind: "member-offline", memberId: "m_b", name: "borealis", repos: ["acme/b"], lastSeenAt: null },
    { kind: "member-note", memberId: "m_b", name: "borealis", code: "X", message: "y" },
  ]);
  assert.deepEqual(counts, { dashboard: 0, fleet: 3, repositories: 3, settings: 0 });
});

test("an engine default is set by the one field changed, and unset when it is emptied", () => {
  const defaults = { initialModel: "claude-opus-5-5", reviewEffort: "high" };
  assert.deepEqual(withEngineDefault(defaults, "reviewModel", "claude-sonnet-5-5"),
    { initialModel: "claude-opus-5-5", reviewEffort: "high", reviewModel: "claude-sonnet-5-5" });
  assert.deepEqual(withEngineDefault(defaults, "initialModel", undefined), { reviewEffort: "high" });
  assert.deepEqual(withEngineDefault(defaults, "reviewEffort", ""), { initialModel: "claude-opus-5-5" });
  // What it was made from is left as it was.
  assert.deepEqual(defaults, { initialModel: "claude-opus-5-5", reviewEffort: "high" });
  assert.deepEqual([...EFFORTS], ["low", "medium", "high", "xhigh", "max"]);
});

test("the repositories listed are the ones the app can see and the ones subscribed to, subscribed first", () => {
  const available = ["acme/zeta", "acme/Alpha", "acme/mid"].map((repo) => ({
    repo, private: false, archived: false, description: null, defaultBranch: "main", htmlUrl: `https://github.com/${repo}`,
  }));
  const rows = repoRows(available, [subscribed("acme/mid", "m_a"), subscribed("acme/gone", null)]);
  assert.deepEqual(rows.map((row) => [row.repo, row.subscribed !== null, row.available !== null]), [
    ["acme/gone", true, false],
    ["acme/mid", true, true],
    ["acme/Alpha", false, true],
    ["acme/zeta", false, true],
  ]);
});

test("a repository's override icon is lit when it sets any model or effort of its own, and only then", () => {
  assert.equal(hasEngineOverride({}), false);
  assert.equal(hasEngineOverride(undefined), false);
  assert.equal(hasEngineOverride({ maxConcurrency: 2, focusMode: true }), false, "settings that override nothing do not light it");
  assert.equal(hasEngineOverride({ initialModel: "" }), false);
  for (const set of [
    { initialModel: "claude-haiku-5-5" }, { reviewModel: "claude-opus-5-5" }, { initialEffort: "low" },
    { reviewEffort: "max" }, { describeModel: "claude-haiku-5-5" },
  ]) assert.equal(hasEngineOverride(set), true, JSON.stringify(set));
  assert.deepEqual(
    withoutEngineOverrides({ maxConcurrency: 2, focusMode: true, initialModel: "claude-haiku-5-5", reviewEffort: "low", describeModel: "claude-opus-5-5" }),
    { maxConcurrency: 2, focusMode: true },
  );
});

/** The Repositories page drawn from a fleet that has been read, without a browser. */
function reposPage(repos: SubscribedRepo[]) {
  const page = new ShipyardRepos();
  const puts: Array<[string, unknown]> = [];
  let refreshed = 0;
  const api = { put: async (path: string, body: unknown) => { puts.push([path, body]); return {}; } } as unknown as Api;
  const store = { refresh: async () => { refreshed += 1; } } as unknown as FleetStore;
  Object.assign(page, {
    api, store,
    _view: {
      loaded: true, error: null, connection: "connected", release: null, operatorEmail: null,
      members: [member("m_a", "atlas", repos.map((r) => r.repo))], repos, github: GITHUB, engineDefaults: {}, clockSkewMs: 0,
    },
  });
  const override = (repo: string) =>
    findTemplates(page.render(), "console-override").find((button) => flatten(button).includes(`overrides for ${repo}`));
  return { page, puts, override, refreshed: () => refreshed };
}

test("each repository's model and effort are behind an override icon, lit when it has any set", () => {
  const plain = subscribed("acme/plain", "m_a");
  const tuned = { ...subscribed("acme/tuned", "m_a"), settings: { maxConcurrency: 2, reviewEffort: "low" } };
  const { page, override } = reposPage([plain, tuned]);
  const markup = flatten(page.render());
  assert.ok(!/>\s*(Hide settings|Settings)\s*</.test(markup), "the word is gone");
  assert.ok(markup.includes('class="console-override-knob"'), "the icon is drawn");
  assert.ok(!flatten(override("acme/plain")).includes("is-lit"));
  assert.ok(flatten(override("acme/plain")).includes('title="Model and effort: engine defaults"'));
  assert.ok(flatten(override("acme/tuned")).includes("console-override is-lit"));
  assert.ok(flatten(override("acme/tuned")).includes('aria-expanded="false"'));

  // Opening one that keeps to the defaults offers nothing to reset.
  click(override("acme/plain"));
  assert.ok(flatten(override("acme/plain")).includes('aria-expanded="true"'));
  assert.ok(!flatten(page.render()).includes("Reset to default"));
});

test("reset to default clears every model and effort override in one save, keeps the rest, and closes the panel", async () => {
  const tuned = {
    ...subscribed("acme/tuned", "m_a"),
    settings: { maxConcurrency: 2, initialModel: "claude-haiku-5-5", reviewModel: "claude-opus-5-5", initialEffort: "high", reviewEffort: "low", describeModel: "claude-haiku-5-5" },
  };
  const { page, puts, override, refreshed } = reposPage([tuned]);
  click(override("acme/tuned"));
  assert.ok(flatten(override("acme/tuned")).includes('aria-expanded="true"'));
  const reset = findTemplate(page.render(), "console-reset");
  assert.ok(flatten(reset).includes("Reset to default"));
  click(reset);
  assert.ok(flatten(override("acme/tuned")).includes('aria-expanded="false"'), "the panel closes at once");
  assert.ok(!flatten(page.render()).includes("Reset to default"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(puts, [["/repos/acme/tuned", { settings: { maxConcurrency: 2 } }]]);
  assert.equal(refreshed(), 1);

  // The fleet as read again has none set: the icon goes dark.
  Object.assign(page, { _view: { ...(page as unknown as { _view: object })._view, repos: [{ ...tuned, settings: { maxConcurrency: 2 } }] } });
  assert.ok(!flatten(override("acme/tuned")).includes("is-lit"));
});

// ── The machines ─────────────────────────────────────────────────────────────

const GB = 2 ** 30;

/** What a member reports of its machine: eight cores, 32 GB, half a terabyte, all of it in hand unless said. */
function machineReading(of: {
  cpu?: number | null; busiest?: number | null; load?: [number, number, number] | null;
  used?: number; free?: number; platformMs?: number | null; lagMs?: number;
} = {}): Record<string, unknown> {
  const o = { cpu: 37, busiest: 80, load: [2.1, 1.8, 1.5], used: 0.5, free: 0.5, platformMs: 48, lagMs: 3, ...of };
  return {
    atMs: NOW,
    cpu: { percent: o.cpu, busiestPercent: o.busiest, cores: 8, load: o.load },
    memory: { usedBytes: 32 * GB * o.used, totalBytes: 32 * GB },
    disk: { freeBytes: 500 * GB * o.free, totalBytes: 500 * GB },
    process: { rssBytes: 0.25 * GB, loopLagMs: o.lagMs, uptimeSeconds: 3 * 3600 },
    platformMs: o.platformMs,
    uptimeSeconds: 2 * 86_400 + 5 * 3600,
  };
}

test("a member's machine is the latest it reported, kept across a restart, and what is not a reading is not taken", () => {
  let state = dashboardReducer(initialState(), stamped("system-update", machineReading()));
  assert.equal(state.system?.cpu.percent, 37);
  assert.deepEqual(state.system?.cpu.load, [2.1, 1.8, 1.5]);
  assert.equal(state.system?.memory.totalBytes, 32 * GB);
  assert.equal(state.eventStream.length, 0, "a reading is not a line of the log");

  // Another machine on another commit: what it sends is drawn only so far as it makes sense.
  state = dashboardReducer(state, stamped("system-update", { atMs: NOW, cpu: "busy" }));
  assert.equal(state.system?.cpu.percent, 37, "something that is not a reading leaves the last one standing");
  const odd = systemReadingOf({
    ...machineReading({ cpu: 150, busiest: -4, load: [1, 2] as unknown as [number, number, number], platformMs: -1 }),
    disk: { freeBytes: 9 * GB, totalBytes: 0 },
    memory: { usedBytes: 40 * GB, totalBytes: 32 * GB },
  });
  assert.deepEqual([odd?.cpu.percent, odd?.cpu.busiestPercent, odd?.cpu.load, odd?.disk, odd?.platformMs], [100, 0, null, null, null]);
  assert.equal(odd?.memory.usedBytes, 32 * GB, "no more in use than there is");
  assert.equal(systemReadingOf(null), null);
  assert.equal(systemReadingOf({ atMs: NOW }), null);

  // Kept like the last usage reading: one to a member, and still true while its process starts again.
  const event = stamped("system-update", machineReading());
  assert.deepEqual(replayOp(event), { set: "system-update" });
  assert.equal(isProcessKey("system-update"), false);
});

test("each gauge says what its machine is doing, and is coloured only when it is the thing to look at", () => {
  const easy = systemView(systemReadingOf(machineReading())!);
  assert.deepEqual(easy.gauges.map((gauge) => [gauge.key, gauge.label, gauge.value, gauge.tone]), [
    ["cpu", "CPU", "37%", "ok"],
    ["memory", "MEM", "50%", "ok"],
    ["disk", "DISK", "250 GB", "ok"],
    ["load", "LOAD", "2.1", "ok"],
    ["network", "NET", "48 MS", "ok"],
    ["lag", "LAG", "3 MS", "ok"],
    ["uptime", "UP", "2D 5H", "ok"],
  ]);
  assert.equal(worstTone(easy), "ok");
  // A bar for what is a share of something, and for nothing else; the disk's fills as it does.
  assert.deepEqual(easy.gauges.map((gauge) => gauge.fillPercent), [37, 50, 50, null, null, null, null]);
  assert.deepEqual(easy.gauges.map((gauge) => gauge.detail), [
    "Processor: 37% of 8 cores busy, the busiest at 80%",
    "Memory: 16 GB of 32 GB in use (50%)",
    "Disk: 250 GB free of 500 GB where its checkouts are kept (50% used)",
    "Load: 2.1 ready to run over the last minute, 1.8 over five, 1.5 over fifteen, on 8 cores",
    "Network: Shipyard answered its last report in 48 ms",
    "Its own process: running 3 ms late at worst, holding 256 MB, up 3h 0m",
    "The machine has been up 2d 5h",
  ]);

  // A machine working hard is a fleet member doing its job: the marks are late.
  const busy = systemView(systemReadingOf(machineReading({ cpu: 88, used: 0.8, free: 0.12, load: [9, 9, 9] }))!);
  assert.equal(worstTone(busy), "ok");

  const struggling = systemView(systemReadingOf(machineReading({
    cpu: 99, used: 0.9, free: 0.03, load: [16, 12, 9], platformMs: 9_000, lagMs: 300,
  }))!);
  assert.deepEqual(struggling.gauges.map((gauge) => [gauge.key, gauge.value, gauge.tone]), [
    ["cpu", "99%", "critical"],
    ["memory", "90%", "warn"],
    ["disk", "15 GB", "critical"],
    ["load", "16", "warn"],
    ["network", "9.0 S", "critical"],
    ["lag", "300 MS", "warn"],
    ["uptime", "2D 5H", "ok"],
  ]);
  assert.equal(worstTone(struggling), "critical");

  // A first reading has no processor use yet; Windows keeps no load average; a member yet to hear back has no distance.
  const first = systemView(systemReadingOf(machineReading({ cpu: null, busiest: null, load: null, platformMs: null }))!);
  assert.deepEqual(first.gauges.map((gauge) => gauge.key), ["cpu", "memory", "disk", "lag", "uptime"]);
  assert.deepEqual([first.gauges[0]?.value, first.gauges[0]?.fillPercent, first.gauges[0]?.tone], ["—", null, "ok"]);

  assert.deepEqual([formatUptime(59), formatUptime(42 * 60), formatUptime(5 * 3600 + 12 * 60), formatUptime(3 * 86_400 + 4 * 3600)],
    ["0m", "42m", "5h 12m", "3d 4h"]);
});

test("each member's heading reads its machine, in columns the whole fleet shares", () => {
  const measured = (repo: string, engines: number, reading: Record<string, unknown>, options: { usedPercent?: number } = {}) =>
    dashboardReducer(memberState(repo, engines, options), stamped("system-update", reading));
  const states = new Map([
    ["m_a", measured("acme/widgets", 2, machineReading())],
    // A Windows machine, which keeps no load average, and is short of everything else.
    ["m_b", measured("acme/gadgets", 3, machineReading({ cpu: 99, used: 0.9, free: 0.03, load: null, platformMs: 312 }), { usedPercent: 93 })],
  ]);
  const { sum } = twoMembers({ states });
  assert.deepEqual(sum.fleet?.map((crew) => [crew.name, crew.system?.cpu.percent]), [["atlas", 37], ["borealis", 99]]);

  const painted = paintField(sum, { nowMs: NOW, viewport: { width: 2000, height: 1000 } });
  assert.deepEqual(painted.model.crews?.map((crew) => crew.system?.gauges.map((gauge) => gauge.key).join(" ")), [
    "cpu memory disk load network lag uptime",
    "cpu memory disk network lag uptime",
  ]);

  /** Where a word was drawn along the line, each time it was. */
  const xs = (text: string): number[] => painted.calls
    .filter((call) => call.method === "fillText" && call.args[0] === text)
    .map((call) => Number(call.args[1]));
  for (const label of ["CPU", "MEM", "DISK", "NET", "LAG", "UP"]) {
    const [atlas, borealis, ...more] = xs(label);
    assert.equal(more.length, 0, `${label} is drawn once for each member`);
    assert.ok(atlas !== undefined && atlas === borealis, `${label} is in one column down the dashboard (${String(atlas)}, ${String(borealis)})`);
  }
  // The machine with no load average leaves that column empty rather than closing up.
  assert.equal(xs("LOAD").length, 1);
  assert.ok(xs("LOAD")[0]! > xs("DISK")[0]! && xs("LOAD")[0]! < xs("NET")[0]!);
  // Left to right in the order they are kept, after everything else the heading says.
  const order = ["CPU", "MEM", "DISK", "LOAD", "NET", "LAG", "UP"].map((label) => xs(label)[0]!);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order[0]! > xs("CLAUDE 5H 41%")[0]!);

  // Trim while it is in hand; a signal only for what is the thing to look at.
  const palette = tokensPalette();
  assert.equal(painted.inkOf("37%")?.rgb, triplet(palette.trim));
  assert.equal(painted.inkOf("99%")?.rgb, triplet(palette.red));
  assert.equal(painted.inkOf("90%")?.rgb, triplet(palette.yellow));
  assert.equal(painted.inkOf("15 GB")?.rgb, triplet(palette.red));
  assert.equal(painted.inkOf("312 MS")?.rgb, triplet(palette.trim));

  // With less room every heading keeps the same gauges, the most telling, and still in one column.
  const narrow = paintField(sum, { nowMs: NOW, viewport: { width: 1150, height: 1000 } });
  const kept = ["CPU", "MEM", "DISK", "LOAD", "NET", "LAG", "UP"].filter((label) => narrow.texts.includes(label));
  assert.ok(kept.length >= 1 && kept.length < 7, `some are kept and some are not (${kept.join(" ")})`);
  assert.deepEqual(kept, ["CPU", "MEM", "DISK", "LOAD", "NET", "LAG", "UP"].slice(0, kept.length), "dropped from the end");
  for (const label of kept.filter((label) => label !== "LOAD")) {
    assert.equal(narrow.texts.filter((text) => text === label).length, 2, `${label} is kept for both members or for neither`);
  }
  // The line on how each member is doing is still there.
  assert.equal(narrow.texts.filter((text) => text === "an engine is running an action").length, 2);

  // Clicking a heading says all of it, where the heading had room for some.
  const said = inspect({ kind: "crew", id: "m_a" }, {
    works: [], engines: [], usageHeading: "", usageTitle: "", hold: null, crews: painted.model.crews,
  });
  assert.ok(said?.body.includes("Processor: 37% of 8 cores busy, the busiest at 80%."));
  assert.ok(said?.body.includes("The machine has been up 2d 5h."));
});

test("a member that is not there says nothing of its machine: what it was doing is not what it is doing", () => {
  const states = new Map([
    ["m_a", dashboardReducer(memberState("acme/widgets", 2), stamped("system-update", machineReading()))],
    ["m_b", dashboardReducer(memberState("acme/gadgets", 3), stamped("system-update", machineReading({ cpu: 99 })))],
  ]);
  const { sum } = twoMembers({ states, borealis: { lastSeenAt: at(-20 * 60_000), connected: false } });
  const painted = paintField(sum, { nowMs: NOW, viewport: { width: 2000, height: 1000 } });
  assert.deepEqual(painted.model.crews?.map((crew) => [crew.name, crew.online, crew.system !== null]), [
    ["atlas", true, true], ["borealis", false, false],
  ]);
  assert.equal(painted.texts.filter((text) => text === "CPU").length, 1);
  assert.ok(!painted.texts.includes("99%"));
  // And one that has not reported yet has no gauges, and nothing is drawn in their place.
  const before = paintField(twoMembers().sum, { nowMs: NOW, viewport: { width: 2000, height: 1000 } });
  assert.ok(!before.texts.includes("CPU"));
});

// The Repositories page is never drawn empty to be filled in later: what the
// browser kept of it is in hand on arriving, and is read again behind that.

const seen = (...names: string[]) => names.map((repo) => ({
  repo, private: false, archived: false, description: null, defaultBranch: "main", htmlUrl: `https://github.com/${repo}`,
}));

/** A browser's storage, as much as is used of it; `full` has it refuse to keep anything. */
function fakeStorage(options: { full?: boolean } = {}) {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (options.full) throw new Error("QuotaExceededError");
      items.set(key, value);
    },
    removeItem: (key: string) => { items.delete(key); },
  };
}

/** A reading of what the app can see that answers when the test says so. */
function heldReading() {
  const asked: Array<{ answer: (repos: ReturnType<typeof seen>) => void; fail: (error: Error) => void }> = [];
  const read = () => new Promise<ReturnType<typeof seen>>((resolve, reject) => { asked.push({ answer: resolve, fail: reject }); });
  return { asked, read };
}

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

test("the Repositories page is kept in the browser as it was last drawn, and what is there that is not it is not read", () => {
  const storage = fakeStorage();
  assert.equal(readKeptRepositories(storage), null);
  const kept: KeptRepositories = {
    github: GITHUB, repos: [subscribed("acme/mid", "m_a")], members: [{ id: "m_a", name: "atlas" }],
    available: seen("acme/mid", "acme/zeta"), readAt: NOW,
  };
  keepRepositories(storage, kept);
  assert.deepEqual(readKeptRepositories(storage), kept);

  // Kept before the installation's list was ever read: there is no list, and no time it was read.
  keepRepositories(storage, { ...kept, available: null, readAt: NOW });
  assert.deepEqual(readKeptRepositories(storage), { ...kept, available: null, readAt: null });

  // Another version's, or anything else under the name, is nothing.
  storage.items.set(KEPT_REPOSITORIES_KEY, JSON.stringify({ v: 0, ...kept }));
  assert.equal(readKeptRepositories(storage), null);
  storage.items.set(KEPT_REPOSITORIES_KEY, "{not json");
  assert.equal(readKeptRepositories(storage), null);
  storage.items.set(KEPT_REPOSITORIES_KEY, JSON.stringify({ v: 1, github: GITHUB }));
  assert.equal(readKeptRepositories(storage), null);

  // A browser with no room for it keeps nothing, rather than the page of some earlier day.
  keepRepositories(storage, kept);
  const full = { ...storage, setItem: fakeStorage({ full: true }).setItem };
  keepRepositories(full, { ...kept, repos: [] });
  assert.equal(readKeptRepositories(storage), null);

  keepRepositories(storage, kept);
  forgetKeptRepositories(storage);
  assert.equal(readKeptRepositories(storage), null);
  // No storage at all (a private window) is no error.
  keepRepositories(null, kept);
  assert.equal(readKeptRepositories(null), null);
});

test("on arriving the kept list is in hand at once and is read again, and the reading replaces it", async () => {
  const { asked, read } = heldReading();
  let changes = 0;
  const kept: KeptRepositories = { github: GITHUB, repos: [], members: [], available: seen("acme/old"), readAt: NOW - 3_600_000 };
  const list = new AvailableList(read, () => { changes += 1; }, kept, () => NOW);

  // Before anything has been asked of GitHub there is a list to draw.
  assert.deepEqual(list.list, { installation: 9, available: seen("acme/old"), readAt: NOW - 3_600_000 });
  assert.deepEqual([list.reading, list.fresh], [false, false]);

  list.follow(9);
  assert.deepEqual([list.reading, list.fresh, asked.length, changes], [true, false, 1, 1]);
  assert.deepEqual(list.list?.available, seen("acme/old"), "what was kept stays in view while it is read again");

  // The installation is the same every time the fleet is read again: one reading, not one each.
  list.follow(9);
  list.follow(9);
  assert.equal(asked.length, 1);

  asked[0]!.answer(seen("acme/new", "acme/old"));
  await settle();
  assert.deepEqual(list.list, { installation: 9, available: seen("acme/new", "acme/old"), readAt: NOW });
  assert.deepEqual([list.reading, list.fresh, list.error, changes], [false, true, null, 2]);

  // The operator changed what the installation can see: it is read again, with the list still in view.
  list.stale();
  list.follow(9);
  assert.deepEqual([list.reading, asked.length, list.list?.available.length], [true, 2, 2]);
});

test("a reading that fails leaves the list in hand and says why", async () => {
  const { asked, read } = heldReading();
  const kept: KeptRepositories = { github: GITHUB, repos: [], members: [], available: seen("acme/old"), readAt: NOW - 60_000 };
  const list = new AvailableList(read, () => undefined, kept, () => NOW);
  list.follow(9);
  asked[0]!.fail(new ApiError(502, "GITHUB_REFUSED", "GitHub would not list the installation's repositories (502)"));
  await settle();
  assert.deepEqual([list.reading, list.fresh], [false, false]);
  assert.equal(list.error, "GitHub would not list the installation's repositories (502)");
  assert.deepEqual(list.list, { installation: 9, available: seen("acme/old"), readAt: NOW - 60_000 });
});

test("a list that is another installation's is dropped, and an answer that comes too late is not taken", async () => {
  const { asked, read } = heldReading();
  const kept: KeptRepositories = { github: GITHUB, repos: [], members: [], available: seen("acme/old"), readAt: NOW - 60_000 };
  const list = new AvailableList(read, () => undefined, kept, () => NOW);

  // The reading is begun for the installation that was kept, before the fleet has been read.
  list.follow(9);
  // The fleet says the app is installed somewhere else now.
  list.follow(12);
  assert.equal(list.list, null, "the other installation's list is not shown as this one's");
  assert.deepEqual([list.reading, asked.length], [true, 2]);

  // The first answer arrives after the second was asked for, and last of all.
  asked[1]!.answer(seen("acme/twelve"));
  await settle();
  asked[0]!.answer(seen("acme/nine"));
  await settle();
  assert.deepEqual(list.list, { installation: 12, available: seen("acme/twelve"), readAt: NOW });
  assert.equal(list.reading, false);

  // Uninstalled: there is nothing to list, and a reading under way is nobody's.
  list.stale();
  list.follow(12);
  list.follow(null);
  assert.deepEqual([list.list, list.reading, list.error], [null, false, null]);
  asked[2]!.answer(seen("acme/late"));
  await settle();
  assert.equal(list.list, null);

  // Nothing kept at all: nothing to show until the first reading is in, which is under way.
  const first = new AvailableList(read, () => undefined, null, () => NOW);
  assert.equal(first.list, null);
  first.follow(9);
  assert.deepEqual([first.list, first.reading], [null, true]);
});

test("a member's standing is said in a word, by the platform's clock", () => {
  const release = "0123456789abcdef0123456789abcdef01234567";
  const on = member("m_a", "atlas", [], { commit: release });
  assert.deepEqual(memberStanding(on, release, NOW), { word: "online", tone: "ok", detail: "connected" });
  assert.equal(memberStanding({ ...on, connected: false }, release, NOW).tone, "ok");
  assert.match(memberStanding({ ...on, connected: false }, release, NOW).detail, /next heartbeat/);
  assert.deepEqual(memberStanding({ ...on, lastSeenAt: null }, release, NOW).word, "not connected yet");
  const off = memberStanding({ ...on, lastSeenAt: at(-10 * 60_000) }, release, NOW);
  assert.deepEqual([off.word, off.tone], ["offline", "down"]);
  assert.match(off.detail, /^last heard from 10m/);
  const behind = memberStanding({ ...on, commit: "abc1234" }, release, NOW);
  assert.deepEqual([behind.word, behind.tone], ["updating", "held"]);
  assert.match(behind.detail, /on abc1234, bringing itself to 0123456/);
  // A platform applied by hand announces no commit, and holds no member to one.
  assert.equal(memberStanding({ ...on, commit: "abc1234" }, null, NOW).word, "online");
  const wrong = memberStanding({ ...on, notes: [{ code: "CLAUDE_AUTH", message: "log in", at: at() }] }, release, NOW);
  assert.deepEqual([wrong.word, wrong.tone, wrong.detail], ["needs attention", "down", "log in"]);
});

test("a member's machine is said with its total memory, beside its other fixed specs", () => {
  const host: HostInfo = { hostname: "atlas.local", platform: "linux", arch: "x64", osRelease: "6.8.0", node: "24.22.3", cpus: 4, totalMemoryMb: 16_384 };
  assert.equal(machineSpecs(host), "linux · x64 · 4 cpus · 16 GB · node 24.22.3");
  assert.equal(machineSpecs({ ...host, totalMemoryMb: 36_864 }), "linux · x64 · 4 cpus · 36 GB · node 24.22.3");
  assert.equal(machineSpecs({ ...host, totalMemoryMb: 15_872 }), "linux · x64 · 4 cpus · 15.5 GB · node 24.22.3");
  assert.equal(machineSpecs({ ...host, totalMemoryMb: 512 }), "linux · x64 · 4 cpus · 512 MB · node 24.22.3");
  // A host that said nothing usable about its memory is left out of that segment, as with the others.
  for (const totalMemoryMb of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined as unknown as number]) {
    assert.equal(machineSpecs({ ...host, totalMemoryMb }), "linux · x64 · 4 cpus · node 24.22.3", `memory of ${totalMemoryMb}`);
  }
  assert.equal(machineSpecs({ ...host, cpus: 0, node: "" }), "linux · x64 · 16 GB");

  // And on the Fleet page, in the member card's Machine row.
  const { page, card } = fleetPage();
  const view = (page as unknown as { _view: { members: FleetMember[] } })._view;
  view.members = view.members.map((m) => (m.id === "m_a" ? { ...m, host } : m));
  assert.match(flatten(card("atlas")), /<dt>Machine<\/dt>[\s\S]*atlas\.local[\s\S]*linux · x64 · 4 cpus · 16 GB · node 24\.22\.3/);
  assert.match(flatten(card("borealis")), /<dt>Machine<\/dt>[\s\S]*not said yet/, "a member that has not said its machine says so");
});

test("a member's Claude account is named by its address, and one it has not said or has lost says so", () => {
  const lapsedNote = { code: "CLAUDE_AUTH", message: "the Claude CLI is not logged in on this machine: run  claude login  there", at: at() };
  const unconfigured = { status: "unconfigured", window: null, usedPercent: null, resetsAtMs: null, fetchedAtMs: NOW, reason: "no Claude login to read it with" } as const;
  const known = member("m_a", "atlas", [], { claudeAccount: "seat.two@example.com" });

  assert.deepEqual(
    { ...claudeAccountView(known, null), title: undefined },
    { email: "seat.two@example.com", standing: null, title: undefined },
  );
  assert.match(claudeAccountView(known, null).title, /The Claude account atlas is logged in to/);
  // Not said yet: just enrolled, or on a commit from before members said so.
  assert.deepEqual(claudeAccountView(member("m_b", "borealis", []), null).standing, null);
  assert.equal(claudeAccountView(member("m_b", "borealis", []), null).email, null);
  assert.match(claudeAccountView(member("m_b", "borealis", []), null).title, /has not said which Claude account/);
  // Logged in to none, as its usage reading says too.
  const none = claudeAccountView(member("m_b", "borealis", []), unconfigured);
  assert.deepEqual(none.standing, { word: "not logged in", tone: "down" });
  assert.equal(none.title, "no Claude login to read it with");
  // Its login lapsed: the address it was on, if any, and that it is on it no longer.
  const lapsed = claudeAccountView({ ...known, notes: [lapsedNote] }, null);
  assert.equal(lapsed.email, "seat.two@example.com");
  assert.deepEqual(lapsed.standing, { word: "login lapsed", tone: "down" });
  assert.match(lapsed.title, /was last logged in to seat\.two@example\.com, and is not now: the Claude CLI is not logged in/);
  assert.equal(claudeAccountView(member("m_c", "cirrus", [], { notes: [lapsedNote] }), unconfigured).title, lapsedNote.message);
  // Another note says nothing about the account.
  assert.equal(claudeAccountView({ ...known, notes: [{ code: "UPDATE_BLOCKED", message: "local changes", at: at() }] }, null).standing, null);

  // And on the Fleet page, as the first fact on each member's card.
  const { page, card } = fleetPage();
  const view = (page as unknown as { _view: { members: FleetMember[] } })._view;
  view.members = view.members.map((m) =>
    m.id === "m_a" ? { ...m, claudeAccount: "seat.two@example.com" }
    : m.id === "m_c" ? { ...m, claudeAccount: "seat.three@example.com", notes: [lapsedNote] }
    : m);
  const atlas = flatten(card("atlas"));
  assert.match(atlas, /<dl class="console-facts">\s*<div>\s*<dt>Claude account<\/dt>/, "the account comes before its usage");
  assert.match(atlas, /<dt>Claude account<\/dt>[\s\S]*<span class="console-account">seat\.two@example\.com<\/span>[\s\S]*<dt>Claude usage<\/dt>/);
  assert.match(flatten(card("borealis")), /<dt>Claude account<\/dt>[\s\S]*not said yet[\s\S]*<dt>Claude usage<\/dt>/);
  const cirrus = flatten(card("cirrus"));
  assert.match(cirrus, /seat\.three@example\.com<\/span>\s*<span class="console-standing is-down">login lapsed<\/span>/);
  const cirrusAccount = cirrus.slice(cirrus.indexOf("<dt>Claude account</dt>"), cirrus.indexOf("<dt>Claude usage</dt>"));
  assert.ok(!cirrusAccount.includes("not said yet"), "a member that said its account does not also say it has not");
});

// ── Re-assigning by drag and drop ───────────────────────────────────────────

/** The Fleet page drawn from a fleet that has been read, without a browser, with a platform that answers as `answer` says. */
function fleetPage(answer: (path: string, body: unknown) => Promise<unknown> = async () => ({}), fleet: DashboardState["fleet"] = null) {
  const page = new ShipyardFleet();
  const puts: Array<[string, unknown]> = [];
  let refreshed = 0;
  const api = { put: async (path: string, body: unknown) => { puts.push([path, body]); return answer(path, body); } } as unknown as Api;
  const members = [member("m_a", "atlas", ["acme/widgets", "acme/tools"]), member("m_b", "borealis", ["acme/gadgets"]), member("m_c", "cirrus", [])];
  const repos = [subscribed("acme/widgets", "m_a"), subscribed("acme/tools", "m_a"), subscribed("acme/gadgets", "m_b")];
  const store = {
    refresh: async () => { refreshed += 1; },
    now: () => NOW,
    getState: () => ({ fleet }),
  } as unknown as FleetStore;
  Object.assign(page, {
    api, store,
    _view: { loaded: true, error: null, connection: "connected", release: null, operatorEmail: null, members, repos, github: GITHUB, engineDefaults: {}, clockSkewMs: 0 },
  });
  const card = (name: string) => findTemplates(page.render(), "console-member is-").find((t) => flatten(t).includes(`Name of ${name}`));
  const chip = (repo: string) => findTemplates(page.render(), "console-chip").find((t) => flatten(t).includes(`>${repo}</a>`));
  return { page, puts, card, chip, refreshed: () => refreshed };
}

/** A drag event, as the browser would hand one: what was carried, and whether the default was prevented. */
function dragEvent() {
  const carried = new Map<string, string>();
  const event = {
    prevented: false,
    preventDefault() { event.prevented = true; },
    dataTransfer: {
      effectAllowed: "uninitialized", dropEffect: "none",
      setData: (type: string, value: string) => { carried.set(type, value); },
    },
    carried,
  };
  return event;
}

/** Call the handler an element binds to `on`, as the browser would on that event. */
function fire(template: Template | undefined, on: string, event: ReturnType<typeof dragEvent> = dragEvent()) {
  assert.ok(template, "the element is rendered");
  const from = template.strings.findIndex((part) => part.trimEnd().endsWith(`@${on}=`));
  assert.ok(from >= 0, `the element listens for ${on}`);
  const handler = template.values[from] as (event: unknown) => void;
  assert.equal(typeof handler, "function");
  handler(event);
  return event;
}


test("the member a card sent the operator to is picked out on the Fleet page, saying what to put right", () => {
  const states = new Map([
    ["m_b", dashboardReducer(memberState("acme/gadgets", 3), stamped("disk-space", { path: "/srv/checkouts", freeBytes: 4 * GB, minFreeBytes: 10 * GB, low: true }))],
  ]);
  const { sum } = twoMembers({ states });
  const { page, card } = fleetPage(undefined, sum.fleet);
  const marked = () => ["atlas", "borealis", "cirrus"].filter((name) => flatten(card(name)).includes("is-focus"));

  assert.deepEqual(marked(), [], "nothing picked out on arriving at the page from its menu");
  Object.assign(page, { member: "m_b" });
  assert.deepEqual(marked(), ["borealis"]);
  assert.ok(flatten(card("borealis")).includes('data-member="m_b"'), "the card can be found to be brought into view");
  assert.ok(flatten(card("borealis")).includes('aria-current="true"'));

  const said = flatten(card("borealis"));
  assert.match(said, /Disk almost full: 4 GB free where it keeps its checkouts \(<code>\/srv\/checkouts<\/code>\)/);
  assert.match(said, /free some space there and it resumes by itself/);
  assert.ok(!flatten(card("atlas")).includes("Disk almost full"), "only the member whose disk it is");
});

test("a member's repository is a draggable link to GitHub, and every card is a place to drop one", () => {
  const { page, chip, card } = fleetPage();
  const widgets = flatten(chip("acme/widgets"));
  assert.ok(widgets.includes('href="https://github.com/acme/widgets"'), "a plain click still goes to GitHub");
  assert.ok(widgets.includes('target="_blank"'));
  assert.ok(widgets.includes('draggable="true"'));
  for (const name of ["atlas", "borealis", "cirrus"]) {
    for (const on of ["dragenter", "dragover", "dragleave", "drop"]) fire(card(name), on);
  }
  assert.ok(flatten(page.render()).includes("Drag a repository from one member onto another"), "the page says it can be done");
});

test("a repository dragged onto another member is assigned to it, as the Repositories page would, and the fleet is read again", async () => {
  const { page, puts, card, chip, refreshed } = fleetPage();

  const start = fire(chip("acme/widgets"), "dragstart");
  assert.equal(start.prevented, false);
  assert.equal(start.dataTransfer.effectAllowed, "move");
  assert.equal(start.carried.get(REPO_DRAG_TYPE), "acme/widgets");
  assert.ok(flatten(chip("acme/widgets")).includes("is-dragged"));

  // Every other card reads as somewhere it can go; the one it came from does not.
  assert.ok(flatten(card("borealis")).includes("is-droppable"));
  assert.ok(flatten(card("cirrus")).includes("is-droppable"));
  assert.ok(!/is-drop/.test(flatten(card("atlas")).split(">")[0]!));

  // Over its own card, the drop is not taken.
  assert.equal(fire(card("atlas"), "dragover").prevented, false);

  // Over borealis, borealis is lit as the target, and stays lit as the pointer crosses its own elements.
  assert.equal(fire(card("borealis"), "dragenter").prevented, true);
  const over = fire(card("borealis"), "dragover");
  assert.equal(over.prevented, true);
  assert.equal(over.dataTransfer.dropEffect, "move");
  assert.ok(flatten(card("borealis")).includes("is-drop"));
  fire(card("borealis"), "dragenter"); // into one of its elements
  fire(card("borealis"), "dragleave"); // out of the card itself
  assert.ok(flatten(card("borealis")).includes("is-drop"), "still the target");
  fire(card("borealis"), "dragleave");
  assert.ok(!flatten(card("borealis")).includes("is-drop\""), "left: no longer the target");
  assert.ok(flatten(card("borealis")).includes("is-droppable"));

  fire(card("borealis"), "dragenter");
  const drop = fire(card("borealis"), "drop");
  assert.equal(drop.prevented, true);
  // While the platform is asked, the repository is shown where it is going, as pending, and both cards are busy.
  assert.ok(flatten(card("borealis")).includes('console-chip is-pending'));
  assert.ok(!flatten(card("atlas")).includes(">acme/widgets<"));
  assert.ok(flatten(card("atlas")).includes('aria-busy="true"'));
  assert.ok(flatten(card("borealis")).includes('aria-busy="true"'));
  assert.ok(!/is-drop/.test(flatten(page.render()).replace(/is-dropp?able/g, "")), "no card is lit once it is dropped");

  await settle();
  assert.deepEqual(puts, [["/repos/acme/widgets", { memberId: "m_b" }]]);
  assert.equal(refreshed(), 1);
  assert.ok(!flatten(page.render()).includes("is-pending"), "drawn as the fleet is read, once it is");
  assert.ok(!flatten(page.render()).includes("is-droppable"));
});

test("a repository dropped onto a member with none is shown there; dropped onto its own member, nothing is done", async () => {
  const { page, puts, card, chip, refreshed } = fleetPage();
  fire(chip("acme/gadgets"), "dragstart");
  fire(card("cirrus"), "dragenter");
  fire(card("cirrus"), "drop");
  assert.ok(flatten(card("cirrus")).includes("is-pending"));
  assert.ok(!flatten(card("cirrus")).includes("none assigned"));
  assert.ok(flatten(card("borealis")).includes("none assigned"));
  await settle();
  assert.deepEqual(puts, [["/repos/acme/gadgets", { memberId: "m_c" }]]);

  // Onto its own card: no call, and the drop is not taken.
  fire(chip("acme/tools"), "dragstart");
  fire(card("atlas"), "dragenter");
  const drop = fire(card("atlas"), "drop");
  assert.equal(drop.prevented, false);
  fire(chip("acme/tools"), "dragend");
  await settle();
  assert.equal(puts.length, 1);
  assert.equal(refreshed(), 1);
  assert.ok(!flatten(page.render()).includes("is-dragged"));

  // Anything else dragged over a card, not a repository from the page, is not taken.
  assert.equal(fire(card("borealis"), "dragover").prevented, false);
  fire(card("borealis"), "drop");
  await settle();
  assert.equal(puts.length, 1);
});

test("a re-assignment the platform refuses says why in the banner, and the cards go back to how they were", async () => {
  const { page, puts, card, chip, refreshed } = fleetPage(async () => {
    throw new ApiError(409, "MEMBER_RETIRED", "borealis has been retired", "pick another member");
  });
  fire(chip("acme/widgets"), "dragstart");
  fire(card("borealis"), "dragenter");
  fire(card("borealis"), "drop");
  await settle();
  assert.deepEqual(puts, [["/repos/acme/widgets", { memberId: "m_b" }]]);
  assert.equal(refreshed(), 0);
  const markup = flatten(page.render());
  assert.ok(markup.includes('class="console-banner" role="alert">borealis has been retired — pick another member<'));
  assert.ok(flatten(card("atlas")).includes(">acme/widgets</a>"), "back on atlas");
  assert.ok(!flatten(card("borealis")).includes("acme/widgets"));
  assert.ok(!markup.includes('aria-busy="true"'));

  // Nothing is picked up while another change is under way.
  Object.assign(page, { _busy: "rename:m_c" });
  assert.equal(fire(chip("acme/widgets"), "dragstart").prevented, true);
  assert.equal(fire(card("borealis"), "dragover").prevented, false);
});

test("a card shows its member's repositories, with one being moved drawn where it is going", () => {
  const atlas = member("m_a", "atlas", ["acme/widgets", "acme/tools"]);
  const borealis = member("m_b", "borealis", ["acme/gadgets"]);
  const moving = { repo: "acme/widgets", from: "m_a", to: "m_b" };
  assert.deepEqual(reposShown(atlas, null), [{ repo: "acme/widgets", pending: false }, { repo: "acme/tools", pending: false }]);
  assert.deepEqual(reposShown(atlas, moving), [{ repo: "acme/tools", pending: false }]);
  assert.deepEqual(reposShown(borealis, moving), [{ repo: "acme/gadgets", pending: false }, { repo: "acme/widgets", pending: true }]);
  // Once the fleet as read again has it there, it is borealis's own, not pending.
  const arrived = member("m_b", "borealis", ["acme/gadgets", "acme/widgets"]);
  assert.deepEqual(reposShown(arrived, moving), [{ repo: "acme/gadgets", pending: false }, { repo: "acme/widgets", pending: false }]);
});

test("a machine is told what to run with the code it was given", () => {
  assert.deepEqual(enrollCommands("enr_abc").at(-1), "npm run enroll -- --code enr_abc");
  assert.ok(enrollCommands("enr_abc")[0]!.includes("github.com/outrightmental/shipyard"));
  assert.deepEqual(enrollCommands("enr_abc").slice(0, 2), [
    "git clone https://github.com/outrightmental/shipyard.git shipyard-fleet",
    "cd shipyard-fleet",
  ]);
});

test("config.json is taken as it is written, and one that names no sign-in is refused", () => {
  const oidc = { issuer: "https://identity.test", clientId: "shipyard", redirectUri: "https://shipyard.test/auth/callback", scope: "openid email offline_access" };
  const config = normalizeConfig({ apiBase: "/api/", wsUrl: "wss://ws.shipyard.test/", release: "abc1234", oidc });
  assert.deepEqual(config, { apiBase: "/api", wsUrl: "wss://ws.shipyard.test", release: "abc1234", oidc });
  // Left unsaid: this origin's callback path, and every scope the console needs.
  assert.deepEqual(normalizeConfig({ wsUrl: "wss://x", oidc: { issuer: "https://identity.test", clientId: "shipyard" } }).oidc, {
    issuer: "https://identity.test", clientId: "shipyard", redirectUri: null, scope: "openid profile email offline_access",
  });
  assert.throws(() => normalizeConfig({ wsUrl: "wss://x" }), /names no sign-in/);
  assert.throws(() => normalizeConfig({ wsUrl: "wss://x", oidc: { issuer: "https://identity.test" } }), /names no sign-in/);
  // What the console was deployed with before Outright Mental ID is no sign-in at all.
  assert.throws(() => normalizeConfig({ wsUrl: "wss://x", cognito: { domain: "d", clientId: "c", region: "r" } }), /names no sign-in/);
  assert.throws(() => normalizeConfig({ oidc }), /names no WebSocket/);
});

test("what went wrong is said with what to do about it, when the platform said", () => {
  assert.equal(errorLine(new ApiError(409, "X", "the app is not installed", "install it")), "the app is not installed — install it");
  assert.equal(errorLine(new ApiError(500, "X", "it broke")), "it broke");
  assert.equal(errorLine(new Error("plain")), "plain");
});
