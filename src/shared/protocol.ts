import type { WireEvent } from "./replay-cache.js";

/**
 * What the platform, the fleet and the console say to one another.
 *
 * Three parties, two channels:
 *
 *   fleet member ──HTTPS──▶ platform        hello, events up, heartbeat, a GitHub token
 *   fleet member ◀───WS──── platform        a poke (config changed), a command (approve, cancel), a release
 *   console      ──HTTPS──▶ platform        everything the operator does (/api/…)
 *   console      ◀───WS──── platform        every member's events, and that the fleet changed
 *   console      ───WS────▶ platform        an Approve press, a cancel
 *
 * A member sends its events up over HTTPS, in order, one batch at a time, and
 * keeps the socket for what must reach it at once. So a member whose socket is
 * down still reports, and hears that its configuration changed at its next
 * heartbeat.
 */

/** The pseudo-member whose events are the platform's own: the work of repositories no member is assigned. */
export const CENTRAL_MEMBER_ID = "central";

/** How often a member with nothing to say says so. */
export const HEARTBEAT_MS = 20_000;

/** A member not heard from for this long is offline. */
export const OFFLINE_AFTER_MS = 75_000;

/** How long an enrollment code lasts. */
export const ENROLL_CODE_MS = 15 * 60_000;

/**
 * What a fleet member is for. A `coder` is one machine and one Claude account,
 * its engines working the repositories assigned to it. A `runner` is a Linux
 * machine that runs the organization's GitHub Actions jobs instead: it keeps
 * copies of GitHub's own runner registered to the organization, is assigned no
 * repositories, and has a cylinder for each runner (design/RUNNERS.md).
 */
export type MemberKind = "coder" | "runner";

/** A member's kind as it was given, `coder` for anything else: every member enrolled before runners was one. */
export function memberKindOf(value: unknown): MemberKind {
  return value === "runner" ? "runner" : "coder";
}

/** The label a runner member's runners carry, and that a job asks for to run on one, unless the platform is told another. */
export const DEFAULT_RUNNER_LABEL = "om-ubuntu";

/** A job asking for a runner member's label that has waited this long for one is an inbox card: usually, the machine is down. */
export const RUNNER_QUEUE_NOTICE_MS = 5 * 60_000;

/**
 * The name GitHub knows a runner member's `index`th runner by (from 1). The
 * member's id, not its name, so a renamed member's runners are still its own;
 * and the platform reads it back off every job GitHub says ran on it.
 */
export function runnerName(memberId: string, index: number): string {
  return `shipyard-${memberId}-${index}`;
}

/** Which member's runner a runner name is, and which of its runners; null for any other runner. */
export function parseRunnerName(name: unknown): { memberId: string; index: number } | null {
  if (typeof name !== "string") return null;
  const match = /^shipyard-(m_[0-9a-f]+)-([1-9][0-9]?)$/.exec(name);
  return match ? { memberId: match[1]!, index: Number(match[2]) } : null;
}

export interface HostInfo {
  hostname: string;
  platform: string;
  arch: string;
  osRelease: string;
  node: string;
  cpus: number;
  totalMemoryMb: number;
}

/** Something a member says about itself that an operator should see: why it cannot update, that its Claude login lapsed. */
export interface MemberNote {
  /** A stable code: "UPDATE_BLOCKED", "CLAUDE_AUTH", "GITHUB_TOKEN". */
  code: string;
  message: string;
  /** ISO time it was last said. */
  at: string;
}

/** A fleet member, as the console sees it. */
export interface FleetMember {
  id: string;
  name: string;
  /** What it is for: coding agents, or GitHub Actions jobs. A platform from before runner members does not say: a coder. */
  kind?: MemberKind;
  /** "active" until an operator retires it. */
  status: "active" | "retired";
  enrolledAt: string;
  enrolledBy: string | null;
  /** ISO time of its last heartbeat or batch of events; null before the first. */
  lastSeenAt: string | null;
  /** The commit its checkout is on. */
  commit: string | null;
  host: HostInfo | null;
  /** The size of its engine pool; for a runner member, how many runners it keeps. */
  maxConcurrency: number;
  /** The repositories assigned to it, "owner/repo". Always empty for a runner member. */
  repos: string[];
  notes: MemberNote[];
  /** Whether it holds a socket open right now. */
  connected: boolean;
}

/** Platform-wide engine model and effort defaults, editable from the console. */
export interface EngineDefaults {
  /** Override the default initial-implementation model platform-wide. */
  initialModel?: string;
  /** Override the default review model platform-wide. */
  reviewModel?: string;
  /** Override the default initial-implementation effort platform-wide. */
  initialEffort?: string;
  /** Override the default review effort platform-wide. */
  reviewEffort?: string;
  /** Override the default PR-description model platform-wide. */
  describeModel?: string;
}

/** Per-repository settings a member applies to its work on it. All optional: Shipyard's defaults otherwise. */
export interface RepoSettings {
  /** How many of the member's engines may work this repository at once. */
  maxConcurrency?: number;
  /** A GitHub Projects v2 board number: turns on Project SDLC for the repository. */
  githubProjectNumber?: number;
  /** GitHub logins to ask for review, in Project SDLC. */
  reviewers?: string[];
  /** Only issues labelled "focus" are picked up. */
  focusMode?: boolean;
  /** Minutes a PR's checks may run before the unfinished ones count as stalled and are cancelled (default 60). */
  checksTimeoutMinutes?: number;
  /** Override the initial-implementation model for this repository. */
  initialModel?: string;
  /** Override the review model for this repository. */
  reviewModel?: string;
  /** Override the initial-implementation effort for this repository. */
  initialEffort?: string;
  /** Override the review effort for this repository. */
  reviewEffort?: string;
  /** Override the PR-description model for this repository. */
  describeModel?: string;
}

/** A repository Shipyard is subscribed to. */
export interface SubscribedRepo {
  /** "owner/repo". */
  repo: string;
  /** The fleet member that works it; null while it is assigned to no one, and gets no work done. */
  memberId: string | null;
  subscribedAt: string;
  subscribedBy: string | null;
  settings: RepoSettings;
}

/** The GitHub App Shipyard connects as, as the console sees it. Never its secrets. */
export interface GitHubStatus {
  /** The app exists: the operator created it from the console. */
  connected: boolean;
  /** The organization it was made for. */
  org: string | null;
  app: { id: number; slug: string; name: string; htmlUrl: string; installUrl: string } | null;
  /** Where it is installed; null until the operator installs it on the organization. */
  installation: {
    id: number;
    account: string;
    repositorySelection: string;
    htmlUrl: string;
    /**
     * Whether the installation has what runner members need: the
     * organization's self-hosted runners to write (to register them), and
     * `workflow_job` events (to see what they run). Absent when it was last
     * read before Shipyard asked about either.
     */
    runners?: RunnerAccess;
  } | null;
}

/** What the GitHub App's installation allows of what runner members need. */
export interface RunnerAccess {
  /** Organization permission "Self-hosted runners": read and write. */
  permission: boolean;
  /** Subscribed to the Workflow job event. */
  jobEvents: boolean;
}

/** The jobs asking for a runner member's label that no runner has taken yet. */
export interface RunnerQueue {
  /** The label the jobs asked for. */
  label: string;
  /** How many are waiting. */
  waiting: number;
  /** When the one that has waited longest was queued; null when none is. */
  oldestQueuedAt: string | null;
}

/** What a runner member keeps its runners as: the answer's `runner`, for a runner member. */
export interface RunnerConfig {
  /** The organization its runners are registered to: the GitHub App's. */
  org: string;
  /** The labels each runner carries besides GitHub's own (self-hosted, Linux, X64). */
  labels: string[];
  /** The organization's runner group they join. */
  group: string;
}

/** A repository the app's installation can see. */
export interface AvailableRepo {
  repo: string;
  private: boolean;
  archived: boolean;
  description: string | null;
  defaultBranch: string;
  htmlUrl: string;
}

/** What a member is told to be: the answer to hello, and to GET /fleet/config. */
export interface MemberConfig {
  member: { id: string; name: string };
  /** What it is for. A member that does not say is a coder. */
  kind?: MemberKind;
  /** How a runner member keeps its runners; null for a coder, and while the GitHub App is not connected. */
  runner?: RunnerConfig | null;
  /** The commit the platform runs; null when it was applied by hand and announces none. */
  release: string | null;
  /** Changes whenever anything below does, so a member knows to ask again. */
  configVersion: string;
  maxConcurrency: number;
  repos: Array<{ repo: string } & RepoSettings>;
  /** Platform-wide engine defaults; per-repo settings override these. A fleet member's own env.yaml has no say in them. */
  engineDefaults: EngineDefaults;
  /** Whether Shipyard can mint this member a GitHub token at all. */
  github: { ready: boolean };
  /**
   * Who the member's commits are by: the GitHub App itself, so that what
   * Shipyard does on GitHub is in its name from the commit to the pull
   * request. Null until the app exists.
   */
  git: { name: string; email: string } | null;
  wsUrl: string;
}

/** The answer to every member post: enough to notice it must ask for its config again, or update. */
export interface MemberAck {
  ok: true;
  release: string | null;
  configVersion: string;
}

/** Everything a console opened now needs: GET /api/state. */
export interface ConsoleState {
  release: string | null;
  serverTimeMs: number;
  /** Who is signed in: their address, and the call sign they chose at Outright Mental ID when the token carries one. */
  operator: { email: string | null; callSign?: string | null };
  members: FleetMember[];
  repos: SubscribedRepo[];
  github: GitHubStatus;
  /** Platform-wide engine defaults, editable from the console. */
  engineDefaults: EngineDefaults;
  /** The jobs waiting for a runner member's runner. */
  runnerQueue?: RunnerQueue;
  /** Each member's replayable events, by member id. */
  cached: Record<string, WireEvent[]>;
}

/** Platform → console, over the socket. */
export type ConsolePush =
  | { t: "events"; member: string; events: WireEvent[] }
  /** A member started again: what its last process was doing is gone. */
  | { t: "member-reset"; member: string }
  /**
   * A member was heard from: its `lastSeenAt` is now `at`. Said as often as
   * that is written, because nothing else tells an open console so — a member
   * doing nothing but its work changes nothing about the fleet, and a console
   * left to its own copy would call it offline a minute after reading it.
   */
  | { t: "seen"; member: string; at: string }
  /** The fleet, the repositories or the GitHub connection changed: read /api/state again. */
  | { t: "changed" }
  /** Too much happened to push: read /api/state again. */
  | { t: "resync" }
  | { t: "pong" };

/** Console → platform, over the socket. */
export type ConsoleSend =
  | { t: "approve"; repo: string; pullRequestNumber: number }
  | { t: "cancel"; member: string; engineIndex: number }
  | { t: "ping" };

/** Platform → member, over the socket. */
export type MemberPush =
  /** Its configuration changed: ask for it again. */
  | { t: "poke" }
  /** The platform runs this commit now. */
  | { t: "release"; release: string | null }
  | { t: "command"; command: "pull-request-approve"; repo: string; pullRequestNumber: number; by: string | null }
  | { t: "command"; command: "cylinder-cancel"; engineIndex: number; by: string | null }
  /** An operator retired this machine: stop, and do not come back. */
  | { t: "retired" }
  | { t: "pong" };

/** A member's status at `nowMs`. */
export function memberOnline(member: Pick<FleetMember, "lastSeenAt" | "status">, nowMs: number): boolean {
  if (member.status !== "active" || member.lastSeenAt === null) return false;
  const seen = Date.parse(member.lastSeenAt);
  return Number.isFinite(seen) && nowMs - seen < OFFLINE_AFTER_MS;
}

/** "owner/repo", or null when it is not one. */
export function parseRepo(value: unknown): { owner: string; name: string; repo: string } | null {
  if (typeof value !== "string") return null;
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(value.trim());
  if (!match) return null;
  return { owner: match[1]!, name: match[2]!, repo: `${match[1]}/${match[2]}` };
}
