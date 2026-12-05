import { CENTRAL_MEMBER_ID, type ConsolePush, type ConsoleState, type MemberAck } from "../shared/protocol.js";
import {
  activeMembers,
  authenticateMember,
  cleanEngineDefaults,
  createEnrollCode,
  enroll,
  getEngineDefaults,
  listConnections,
  listMemberRows,
  listRepoRows,
  memberConfig,
  memberView,
  putEngineDefaults,
  pushToConsoles,
  pushToMember,
  recordMemberReport,
  refreshConfigVersion,
  repoView,
  retireMember,
  updateMember,
  type MemberRow,
} from "./fleet.js";
import {
  beginManifest,
  completeManifest,
  disconnectGithub,
  githubForMembers,
  githubStatus,
  installationToken,
  listAvailableRepos,
  refreshInstallation,
  runnerToken,
  verifyWebhook,
} from "./github-app.js";
import { operatorFromClaims } from "./jwt.js";
import { PlatformError, refuse, type Operator, type Platform } from "./platform.js";
import { cachedEvents, forgetMember, isWireEvent, MAX_EVENTS_PER_POST, relayEvents, resetMemberProcess } from "./relay.js";
import { deleteRepo, putRepo } from "./repos.js";
import { replayRunnerJobs, runnerQueue, takeWorkflowJob } from "./runners.js";
import { forgetTold, tellSignalQuota } from "./signal.js";
import { refreshUnassigned } from "./tick.js";
import { memberKindOf, memberOnline } from "../shared/protocol.js";
import type { WireEvent } from "../shared/replay-cache.js";

/**
 * The platform's HTTP API. Four kinds of caller, each proving itself its own
 * way:
 *
 *   /api/…      the console: an operator, whose Outright Mental ID token API
 *               Gateway has already verified (the claims arrive with the
 *               request)
 *   /enroll     a machine with a one-time code
 *   /fleet/…    a fleet member, by the token only it holds
 *   /hooks/…    GitHub, by the signature of the webhook's body
 *
 * and /healthz, which proves nothing and says only which commit runs.
 */
export interface HttpRequest {
  method: string;
  path: string;
  /** Lower-cased names. */
  headers: Record<string, string>;
  /** The body as text, already decoded. */
  body: string;
  /** What API Gateway's JWT authorizer verified, on /api/… routes. */
  claims: Record<string, unknown> | null;
}

export interface HttpResponse {
  status: number;
  body: unknown;
}

function ok(body: Record<string, unknown> = {}): HttpResponse {
  return { status: 200, body: { ok: true, ...body } };
}

function parseBody(request: HttpRequest): Record<string, unknown> {
  if (!request.body) return {};
  try {
    const parsed = JSON.parse(request.body) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Said below.
  }
  return refuse(400, "BODY_NOT_JSON", "the request's body is not a JSON object");
}

/** Run a request to an answer: a refusal is an answer too, and anything else that goes wrong is a 500 and a log line. */
export async function handleHttp(p: Platform, request: HttpRequest): Promise<HttpResponse> {
  try {
    return await route(p, request);
  } catch (error) {
    if (error instanceof PlatformError) {
      return {
        status: error.status,
        body: { ok: false, code: error.code, error: error.message, ...(error.remedy ? { remedy: error.remedy } : {}) },
      };
    }
    p.log(`${request.method} ${request.path} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return { status: 500, body: { ok: false, code: "INTERNAL", error: "the platform could not do that" } };
  }
}

async function route(p: Platform, request: HttpRequest): Promise<HttpResponse> {
  const { method, path } = request;
  if (path === "/healthz") return ok({ service: "shipyard", release: p.settings.release });
  if (path.startsWith("/api/")) return consoleRoute(p, request, path.slice("/api".length));
  if (path === "/enroll" && method === "POST") return ok({ ...(await enroll(p, parseBody(request))) });
  if (path === "/enroll/status" && method === "GET") {
    const member = await authenticateMember(p, request.headers["authorization"]);
    return ok({ member: { id: member.id, name: member.name, online: memberOnline(member, p.now()), lastSeenAt: member.lastSeenAt } });
  }
  if (path.startsWith("/fleet/")) return fleetRoute(p, request, path.slice("/fleet".length));
  if (path === "/hooks/github" && method === "POST") return githubHook(p, request);
  return refuse(404, "NOT_FOUND", `nothing answers ${method} ${path}`);
}

// ── The console ──────────────────────────────────────────────────────────────

async function consoleState(p: Platform, operator: Operator): Promise<ConsoleState> {
  const [memberRows, repoRows, connections, github, engineDefaults, queue] = await Promise.all([
    listMemberRows(p), listRepoRows(p), listConnections(p), githubStatus(p), getEngineDefaults(p), runnerQueue(p),
  ]);
  const active = activeMembers(memberRows);
  const ids = [...active.map((member) => member.id), CENTRAL_MEMBER_ID];
  const caches = await Promise.all(ids.map((id) => cachedEvents(p, id)));
  const cached: Record<string, WireEvent[]> = {};
  ids.forEach((id, index) => { cached[id] = caches[index]!; });
  return {
    release: p.settings.release,
    serverTimeMs: p.now(),
    operator: { email: operator.email, callSign: operator.callSign },
    members: active.map((member) => memberView(member, repoRows, connections)),
    repos: repoRows.map(repoView).sort((a, b) => (a.repo.toLowerCase() < b.repo.toLowerCase() ? -1 : 1)),
    github,
    engineDefaults,
    runnerQueue: queue,
    cached,
  };
}

async function consoleRoute(p: Platform, request: HttpRequest, path: string): Promise<HttpResponse> {
  const operator = operatorFromClaims(request.claims);
  if (!operator) return refuse(401, "NOT_SIGNED_IN", "sign in to Shipyard first");
  const { method } = request;
  const by = operator.email ?? operator.sub;

  if (path === "/state" && method === "GET") return ok({ ...(await consoleState(p, operator)) });

  // The platform's own reading of the unassigned repositories, asked for by a console that has just opened.
  if (path === "/central/refresh" && method === "POST") return ok({ ...(await refreshUnassigned(p)) });

  // ── Fleet ──
  if (path === "/fleet/enroll-codes" && method === "POST") {
    const code = await createEnrollCode(p, by);
    return ok({ ...code, platformUrl: p.settings.publicUrl });
  }
  const member = /^\/fleet\/(m_[0-9a-f]+)$/.exec(path);
  if (member && method === "PATCH") {
    const updated = await updateMember(p, member[1]!, parseBody(request));
    await pushToMember(p, updated.id, { t: "poke" });
    await pushToConsoles(p, { t: "changed" });
    return ok({ member: { id: updated.id, name: updated.name, maxConcurrency: updated.maxConcurrency } });
  }
  if (member && method === "DELETE") {
    const memberId = member[1]!;
    const released = await retireMember(p, memberId, by);
    // Told before its sockets are forgotten, so a member that is listening stops at once.
    await pushToMember(p, memberId, { t: "retired" });
    await forgetMember(p, memberId);
    await forgetTold(p, memberId);
    await pushToConsoles(p, { t: "changed" });
    return ok({ released });
  }

  // ── GitHub ──
  if (path === "/github" && method === "GET") return ok({ github: await githubStatus(p) });
  if (path === "/github/manifest" && method === "POST") return ok({ ...(await beginManifest(p, parseBody(request))) });
  if (path === "/github/app" && method === "POST") {
    const github = await completeManifest(p, parseBody(request), by);
    await pushToConsoles(p, { t: "changed" });
    return ok({ github });
  }
  if (path === "/github/refresh" && method === "POST") {
    const github = await refreshInstallation(p);
    await pushToConsoles(p, { t: "changed" });
    return ok({ github });
  }
  if (path === "/github" && method === "DELETE") {
    await disconnectGithub(p);
    await pushToConsoles(p, { t: "changed" });
    return ok({ github: await githubStatus(p) });
  }
  if (path === "/github/repositories" && method === "GET") return ok({ available: await listAvailableRepos(p) });

  // ── Engine defaults ──
  if (path === "/engine-defaults" && method === "GET") {
    return ok({ engineDefaults: await getEngineDefaults(p) });
  }
  if (path === "/engine-defaults" && method === "PUT") {
    const saved = await putEngineDefaults(p, cleanEngineDefaults(parseBody(request)));
    const members = await listMemberRows(p);
    await Promise.all(
      members
        .filter((m) => m.status === "active")
        .map(async (m) => { await refreshConfigVersion(p, m.id); await pushToMember(p, m.id, { t: "poke" }); }),
    );
    await pushToConsoles(p, { t: "changed" });
    return ok({ engineDefaults: saved });
  }

  // ── Repositories ──
  const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
  if (repo && method === "PUT") {
    const name = `${decodeURIComponent(repo[1]!)}/${decodeURIComponent(repo[2]!)}`;
    const saved = await putRepo(p, name, parseBody(request), by);
    // Unassigned, it is the platform's to read: at once, so it is on the dashboard before the next tick.
    if (saved.memberId === null) await refreshUnassigned(p, { only: [saved.repo] }).catch(() => undefined);
    return ok({ repo: saved });
  }
  if (repo && method === "DELETE") {
    await deleteRepo(p, `${decodeURIComponent(repo[1]!)}/${decodeURIComponent(repo[2]!)}`);
    return ok();
  }

  return refuse(404, "NOT_FOUND", `nothing answers ${method} /api${path}`);
}

// ── The fleet ────────────────────────────────────────────────────────────────

function ack(p: Platform, member: MemberRow): MemberAck {
  return { ok: true, release: p.settings.release, configVersion: member.configVersion };
}

/** A member's post says it is there, and may say more about it: taken in before the post itself is answered. */
async function heard(p: Platform, member: MemberRow, body: Record<string, unknown>): Promise<MemberRow> {
  const { member: updated, restarted, changed } = await recordMemberReport(p, member, body);
  if (restarted) {
    await resetMemberProcess(p, member.id);
    // Its runners ran on through the restart: what they run is said again.
    await replayRunnerJobs(p, updated);
  }
  if (changed || restarted) {
    await pushToConsoles(p, { t: "changed" });
  } else if (updated.lastSeenAt && updated.lastSeenAt !== member.lastSeenAt) {
    // Nothing a console would read the fleet again for, and yet the one thing
    // it judges "offline" by has moved. On 2026-11-20 a member that had posted
    // every few seconds for a quarter of an hour stood on the dashboard as
    // offline, last heard from thirteen minutes before: the console's copy of
    // when was as old as its last reading. So it is told, as often as it is
    // written. Being told is not what the member's post is for: a console that
    // cannot be reached does not hold it up.
    await pushToConsoles(p, { t: "seen", member: member.id, at: updated.lastSeenAt } satisfies ConsolePush)
      .catch((error) => p.log(`seen ${member.id}: ${error instanceof Error ? error.message : String(error)}`));
  }
  return updated;
}

async function fleetRoute(p: Platform, request: HttpRequest, path: string): Promise<HttpResponse> {
  const authenticated = await authenticateMember(p, request.headers["authorization"]);
  const { method } = request;

  if (path === "/hello" && method === "POST") {
    const member = await heard(p, authenticated, parseBody(request));
    return ok({ config: await memberConfig(p, member, await githubForMembers(p)) });
  }

  if (path === "/config" && method === "GET") {
    return ok({ config: await memberConfig(p, authenticated, await githubForMembers(p)) });
  }

  if (path === "/beat" && method === "POST") {
    const member = await heard(p, authenticated, parseBody(request));
    return { status: 200, body: ack(p, member) };
  }

  if (path === "/events" && method === "POST") {
    const body = parseBody(request);
    const member = await heard(p, authenticated, body);
    const raw = Array.isArray(body["events"]) ? body["events"] : [];
    if (raw.length > MAX_EVENTS_PER_POST) return refuse(413, "TOO_MANY_EVENTS", `at most ${MAX_EVENTS_PER_POST} events in one post`);
    // A member speaks for the repositories assigned to it and no others: one
    // taken away a moment ago must not be put back on the dashboard by a
    // report that was already on its way.
    const mine = new Set((await listRepoRows(p)).filter((repo) => repo.memberId === member.id).map((repo) => repo.repo));
    const events = raw.filter(isWireEvent).filter((event) => {
      if (event.type !== "lifecycle-update" && event.type !== "snapshot-update") return true;
      return mine.has(String(event.data["repo"] ?? ""));
    });
    await relayEvents(p, member.id, events);
    // The member's reading of its Claude account's quota, when this post carries
    // a live one, is passed on to Signal. It waits three seconds at most and
    // cannot fail: the post is answered whatever Signal does (signal.ts).
    await tellSignalQuota(p, member, events);
    return { status: 200, body: ack(p, member) };
  }

  if (path === "/runner-token" && method === "POST") {
    if (memberKindOf(authenticated.kind) !== "runner") {
      return refuse(403, "NOT_A_RUNNER", "only a runner member registers GitHub Actions runners", "enroll the machine with --runner");
    }
    const kind = parseBody(request)["kind"] === "remove" ? "remove" : "registration";
    const token = await runnerToken(p, kind);
    return ok({ kind, token: token.token, expiresAt: token.expiresAt, org: token.org });
  }

  if (path === "/github-token" && method === "POST") {
    const repos = (await listRepoRows(p)).filter((repo) => repo.memberId === authenticated.id).map((repo) => repo.repo).sort();
    if (repos.length === 0) {
      return refuse(409, "NO_REPOSITORIES", "no repository is assigned to this fleet member", "assign it one in the console: Repositories");
    }
    const token = await installationToken(p, repos);
    return ok({ token: token.token, expiresAt: token.expiresAt, repos });
  }

  return refuse(404, "NOT_FOUND", `nothing answers ${method} /fleet${path}`);
}

// ── GitHub's webhooks ────────────────────────────────────────────────────────

async function githubHook(p: Platform, request: HttpRequest): Promise<HttpResponse> {
  if (!(await verifyWebhook(p, request.body, request.headers["x-hub-signature-256"]))) {
    return refuse(401, "SIGNATURE", "that webhook is not signed by the GitHub App");
  }
  const event = request.headers["x-github-event"] ?? "";
  // The app was installed, removed, given other repositories, or its new permissions were accepted: find it again.
  if (event === "installation" || event === "installation_repositories") {
    await refreshInstallation(p).catch((error) => p.log(`webhook ${event}: ${error instanceof Error ? error.message : String(error)}`));
    await pushToConsoles(p, { t: "changed" });
  }
  // A job queued, started or finished: what runner members run (runners.ts).
  if (event === "workflow_job") {
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(request.body) as Record<string, unknown>; } catch { /* signed, and still not JSON: nothing to take */ }
    const { queueChanged } = await takeWorkflowJob(p, payload);
    if (queueChanged) await pushToConsoles(p, { t: "changed" });
  }
  return { status: 202, body: { ok: true, event } };
}
