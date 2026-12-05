import { memberOnline, RUNNER_QUEUE_NOTICE_MS, type FleetMember, type GitHubStatus, type RunnerQueue, type SubscribedRepo } from "./protocol.js";

/**
 * What an operator should be told about the fleet without having to go and
 * look: the things that mean work is not getting done.
 *
 * A subscribed repository does nothing until it is assigned to a fleet member,
 * and a member does nothing until it is assigned a repository, so each of
 * those standing alone is said. So is a member that has work and is not there
 * to do it, and whatever a member has said is wrong with itself.
 *
 * A runner member is assigned nothing by design, so that alone is not said of
 * it; that it is offline is, since jobs wait for it whatever it is assigned.
 * So is a job that has waited too long for one, and a GitHub App that cannot
 * yet do what runner members need.
 *
 * Worked out from the fleet and the clock alone, in the console, so "offline"
 * turns up as the minute passes rather than at the next thing the platform
 * happens to send.
 */
export type FleetNotice =
  | { kind: "github-not-connected" }
  | { kind: "github-not-installed"; installUrl: string }
  | { kind: "no-fleet" }
  | { kind: "repo-unassigned"; repo: string }
  | { kind: "member-unassigned"; memberId: string; name: string }
  | { kind: "member-offline"; memberId: string; name: string; repos: string[]; lastSeenAt: string | null }
  | { kind: "member-note"; memberId: string; name: string; code: string; message: string }
  /** GitHub Actions jobs have waited more than RUNNER_QUEUE_NOTICE_MS for a runner member's runner. */
  | { kind: "runner-queue"; label: string; waiting: number; oldestQueuedAt: string }
  /** There is a runner member, and the GitHub App's installation lacks what it needs. */
  | { kind: "runner-access"; missing: Array<"permission" | "job-events">; settingsUrl: string };

export interface FleetView {
  members: readonly FleetMember[];
  repos: readonly SubscribedRepo[];
  github: GitHubStatus;
  /** The jobs waiting for a runner member's runner; absent from a platform that does not say. */
  runnerQueue?: RunnerQueue | null;
}

/** A stable id for a notice, so a card for it keeps its place. */
export function noticeId(notice: FleetNotice): string {
  switch (notice.kind) {
    case "repo-unassigned": return `repo-unassigned:${notice.repo}`;
    case "member-unassigned": return `member-unassigned:${notice.memberId}`;
    case "member-offline": return `member-offline:${notice.memberId}`;
    case "member-note": return `member-note:${notice.memberId}:${notice.code}`;
    default: return notice.kind;
  }
}

export function fleetNotices(fleet: FleetView, nowMs: number): FleetNotice[] {
  const notices: FleetNotice[] = [];
  const active = fleet.members.filter((member) => member.status === "active");

  if (!fleet.github.connected) {
    notices.push({ kind: "github-not-connected" });
  } else if (fleet.github.installation === null && fleet.github.app !== null) {
    notices.push({ kind: "github-not-installed", installUrl: fleet.github.app.installUrl });
  }
  if (active.length === 0) notices.push({ kind: "no-fleet" });

  const known = new Set(active.map((member) => member.id));
  for (const repo of fleet.repos) {
    // Assigned to a member that has since been retired is assigned to no one.
    if (repo.memberId === null || !known.has(repo.memberId)) {
      notices.push({ kind: "repo-unassigned", repo: repo.repo });
    }
  }

  for (const member of active) {
    const repos = fleet.repos.filter((repo) => repo.memberId === member.id).map((repo) => repo.repo);
    if (member.kind === "runner") {
      if (!memberOnline(member, nowMs)) {
        notices.push({ kind: "member-offline", memberId: member.id, name: member.name, repos: [], lastSeenAt: member.lastSeenAt });
      }
    } else if (repos.length === 0) {
      notices.push({ kind: "member-unassigned", memberId: member.id, name: member.name });
    } else if (!memberOnline(member, nowMs)) {
      notices.push({ kind: "member-offline", memberId: member.id, name: member.name, repos, lastSeenAt: member.lastSeenAt });
    }
    for (const note of member.notes) {
      notices.push({ kind: "member-note", memberId: member.id, name: member.name, code: note.code, message: note.message });
    }
  }

  const runners = active.filter((member) => member.kind === "runner");
  const access = fleet.github.installation?.runners;
  if (runners.length > 0 && access && fleet.github.app !== null && (!access.permission || !access.jobEvents)) {
    const missing: Array<"permission" | "job-events"> = [];
    if (!access.permission) missing.push("permission");
    if (!access.jobEvents) missing.push("job-events");
    notices.push({ kind: "runner-access", missing, settingsUrl: appSettingsUrl(fleet.github) });
  }

  const queue = fleet.runnerQueue;
  const oldest = queue?.oldestQueuedAt ? Date.parse(queue.oldestQueuedAt) : NaN;
  if (queue && queue.waiting > 0 && Number.isFinite(oldest) && nowMs - oldest >= RUNNER_QUEUE_NOTICE_MS) {
    notices.push({ kind: "runner-queue", label: queue.label, waiting: queue.waiting, oldestQueuedAt: queue.oldestQueuedAt! });
  }
  return notices;
}

/** Where the GitHub App's permissions and events are changed: its settings, under the organization. */
export function appSettingsUrl(github: Pick<GitHubStatus, "org" | "app">): string {
  if (github.org && github.app) {
    return `https://github.com/organizations/${github.org}/settings/apps/${github.app.slug}/permissions`;
  }
  return github.app?.htmlUrl ?? "https://github.com/settings/apps";
}
