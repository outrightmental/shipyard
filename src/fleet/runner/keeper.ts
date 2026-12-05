import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { runnerName, type MemberConfig, type RunnerConfig } from "../../shared/protocol.js";

/**
 * A runner member keeping its runners (design/RUNNERS.md): as many copies of
 * GitHub's own runner (actions/runner) as Shipyard says it has cylinders, each
 * registered to the organization and running as a systemd service of its own.
 *
 * Each runner is a directory under the member's runners root, named for its
 * place (`<root>/1`, `<root>/2`, …), registered under `runnerName(member, n)`
 * so that the platform can tell which cylinder a job ran on. They are services
 * apart from the member so that the member can stop, update itself and start
 * again while they go on running jobs: nothing here is ever in a job's way.
 *
 * What it does, each time it is asked (`reconcile`):
 *
 *   1. a runner short of the number is set up: GitHub's runner package (the
 *      latest release, its checksum checked), registered with a token
 *      Shipyard mints for it, installed as a service and started;
 *   2. a runner whose service has stopped is started again;
 *   3. a runner past the number is taken away — only while it is running no
 *      job — with a removal token Shipyard mints;
 *
 * and anything it could not do is said as the member's note, which the
 * console shows until it can.
 *
 * Installing and starting a service takes root: the member's user has
 * passwordless sudo, as GitHub's own runners do (design/RUNNERS.md, the machine).
 * Every command is run with `sudo -n`, so a machine without it says so rather
 * than waiting for a password nobody will type.
 */

/** The note a runner member raises about its runners. */
export const NOTE_RUNNERS = "RUNNERS";

/** What a command run comes back with. */
export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export type Run = (command: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }) => RunResult;

/** Run a command to its end, and say how it went. Never throws. */
export const run: Run = (command, args, options = {}) => {
  const result = spawnSync(command, [...args], {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 120_000,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: result.status === 0 && !result.error,
    stdout: (result.stdout ?? "").toString(),
    stderr: ((result.stderr ?? "").toString() || (result.error ? result.error.message : "")).trim(),
  };
};

/** What the keeper asks Shipyard for. */
export interface RunnerTokens {
  runnerToken(kind: "registration" | "remove"): Promise<{ token: string; org: string }>;
}

export interface RunnerKeeperOptions {
  memberId: string;
  /** Where the runners are kept: `<home>/runners`. */
  root: string;
  tokens: RunnerTokens;
  log: (line: string) => void;
  /** Say what is wrong with the runners, or that nothing is. */
  setNote: (code: string, message: string | null) => void;
  /** The user the runners' services run as: this one. */
  user?: string;
  /** For tests. */
  run?: Run;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
}

/** A runner as the keeper finds it on disk. */
export interface RunnerSlot {
  index: number;
  name: string;
  dir: string;
  /** Registered with GitHub: `config.sh` wrote its `.runner`. */
  configured: boolean;
  /** Its systemd unit, as `svc.sh install` wrote it to `.service`; null before it was installed. */
  unit: string | null;
}

/** GitHub's runner package for this machine, as `actions-runner-linux-<arch>`. */
export function runnerArch(arch: string = os.arch()): string | null {
  if (arch === "x64") return "x64";
  if (arch === "arm64") return "arm64";
  return null;
}

/** The runners kept under `root`, by their place: whatever is there, past the number or not. */
export function slotsUnder(root: string, memberId: string): RunnerSlot[] {
  if (!existsSync(root)) return [];
  const slots: RunnerSlot[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[1-9][0-9]?$/.test(entry.name)) continue;
    const index = Number(entry.name);
    slots.push(slotAt(root, memberId, index));
  }
  return slots.sort((a, b) => a.index - b.index);
}

export function slotAt(root: string, memberId: string, index: number): RunnerSlot {
  const dir = join(root, String(index));
  const serviceFile = join(dir, ".service");
  const unit = existsSync(serviceFile) ? readFileSync(serviceFile, "utf8").trim() || null : null;
  return { index, name: runnerName(memberId, index), dir, configured: existsSync(join(dir, ".runner")), unit };
}

/** A release of actions/runner: its version, and where this machine's package is. */
interface RunnerRelease {
  version: string;
  url: string;
  /** "sha256:<hex>", when GitHub says it. */
  digest: string | null;
}

export class RunnerKeeper {
  private readonly run: Run;
  private readonly fetchImpl: typeof fetch;
  private readonly user: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string | null;
  private reconciling: Promise<void> | null = null;

  constructor(private readonly options: RunnerKeeperOptions) {
    this.run = options.run ?? run;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.user = options.user ?? os.userInfo().username;
    this.platform = options.platform ?? process.platform;
    this.arch = runnerArch(options.arch);
  }

  /** The runners as they are on disk now. */
  slots(): RunnerSlot[] {
    return slotsUnder(this.options.root, this.options.memberId);
  }

  /** Bring the runners to what `config` says: one at a time, however often it is asked. */
  reconcile(config: Pick<MemberConfig, "maxConcurrency" | "runner">): Promise<void> {
    this.reconciling ??= this.reconcileOnce(config).finally(() => { this.reconciling = null; });
    return this.reconciling;
  }

  private async reconcileOnce(config: Pick<MemberConfig, "maxConcurrency" | "runner">): Promise<void> {
    const problems: string[] = [];
    if (this.platform !== "linux" || this.arch === null) {
      this.options.setNote(NOTE_RUNNERS, `a runner member runs on Linux, x64 or arm64: this is ${this.platform}/${os.arch()}`);
      return;
    }
    const runner = config.runner ?? null;
    if (runner === null) {
      this.options.setNote(NOTE_RUNNERS, "Shipyard has not said where to register runners: connect it to GitHub (Repositories)");
      return;
    }
    mkdirSync(this.options.root, { recursive: true });
    const wanted = Math.max(0, config.maxConcurrency);

    // 1 and 2: every runner up to the number, set up and running.
    for (let index = 1; index <= wanted; index++) {
      const slot = slotAt(this.options.root, this.options.memberId, index);
      try {
        if (!slot.configured) await this.setUp(slot, runner);
        else this.keepRunning(slot);
      } catch (error) {
        problems.push(`runner ${index}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 3: every runner past it, taken away once it is idle.
    for (const slot of this.slots().filter((candidate) => candidate.index > wanted)) {
      try {
        if (this.busy(slot)) continue;
        await this.takeAway(slot);
      } catch (error) {
        problems.push(`runner ${slot.index}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    this.options.setNote(NOTE_RUNNERS, problems.length === 0 ? null : problems.join("; "));
  }

  /** Whether a runner is running a job now: its worker process, run from its own directory. */
  busy(slot: RunnerSlot): boolean {
    return this.run("pgrep", ["-f", join(slot.dir, "bin", "Runner.Worker")]).ok;
  }

  /** Root's part of keeping a runner, with no password to wait for. */
  private sudo(args: readonly string[], cwd?: string): RunResult {
    return this.run("sudo", ["-n", ...args], cwd ? { cwd } : {});
  }

  private keepRunning(slot: RunnerSlot): void {
    if (slot.unit === null) {
      // Registered and never installed as a service: an earlier try stopped half-way.
      this.install(slot);
      return;
    }
    if (this.run("systemctl", ["is-active", "--quiet", slot.unit]).ok) return;
    this.options.log(`runner ${slot.index} (${slot.unit}) is not running: starting it.`);
    const started = this.sudo(["systemctl", "start", slot.unit]);
    if (!started.ok) throw new Error(`its service would not start: ${lastLine(started.stderr)}`);
  }

  private async setUp(slot: RunnerSlot, runner: RunnerConfig): Promise<void> {
    const pkg = await this.package();
    // A directory left from a try that stopped before registering is set up again from the start.
    rmSync(slot.dir, { recursive: true, force: true });
    cpSync(pkg, slot.dir, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });

    const { token, org } = await this.options.tokens.runnerToken("registration");
    const configured = this.run("./config.sh", [
      "--unattended",
      "--url", `https://github.com/${runner.org || org}`,
      "--token", token,
      "--name", slot.name,
      "--labels", runner.labels.join(","),
      "--runnergroup", runner.group,
      "--work", "_work",
      "--replace",
    ], { cwd: slot.dir, timeoutMs: 180_000 });
    if (!configured.ok) throw new Error(`GitHub would not register it: ${lastLine(configured.stderr || configured.stdout)}`);
    this.options.log(`runner ${slot.index} registered as ${slot.name} (${runner.labels.join(", ")}).`);
    this.install(slotAt(this.options.root, this.options.memberId, slot.index));
  }

  private install(slot: RunnerSlot): void {
    const installed = this.sudo(["./svc.sh", "install", this.user], slot.dir);
    if (!installed.ok) {
      throw new Error(`its service could not be installed (it takes passwordless sudo): ${lastLine(installed.stderr || installed.stdout)}`);
    }
    const started = this.sudo(["./svc.sh", "start"], slot.dir);
    if (!started.ok) throw new Error(`its service would not start: ${lastLine(started.stderr || started.stdout)}`);
    this.options.log(`runner ${slot.index} is running as a service.`);
  }

  private async takeAway(slot: RunnerSlot): Promise<void> {
    if (slot.unit !== null) {
      this.sudo(["./svc.sh", "stop"], slot.dir);
      const uninstalled = this.sudo(["./svc.sh", "uninstall"], slot.dir);
      if (!uninstalled.ok) throw new Error(`its service could not be removed: ${lastLine(uninstalled.stderr || uninstalled.stdout)}`);
    }
    if (slot.configured) {
      const { token } = await this.options.tokens.runnerToken("remove");
      const removed = this.run("./config.sh", ["remove", "--token", token], { cwd: slot.dir, timeoutMs: 120_000 });
      if (!removed.ok) throw new Error(`GitHub would not remove it: ${lastLine(removed.stderr || removed.stdout)}`);
    }
    rmSync(slot.dir, { recursive: true, force: true });
    this.options.log(`runner ${slot.index} (${slot.name}) taken away: the member has fewer runners now.`);
  }

  // ── GitHub's runner package ──────────────────────────────────────────────

  /**
   * The newest runner package, unpacked once under `<root>/.package/<version>`
   * and copied for each runner set up. Each runner updates itself from then
   * on, as GitHub's runners do.
   */
  private async package(): Promise<string> {
    const release = await this.latestRelease();
    const dir = join(this.options.root, ".package", release.version);
    if (existsSync(join(dir, "config.sh"))) return dir;

    const res = await this.fetchImpl(release.url, { headers: { "user-agent": "shipyard-fleet" }, signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`the runner package could not be downloaded (${res.status})`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (release.digest !== null) {
      const want = release.digest.replace(/^sha256:/, "").toLowerCase();
      const got = createHash("sha256").update(bytes).digest("hex");
      if (got !== want) throw new Error(`the runner package's checksum is not GitHub's (${got.slice(0, 12)}…, not ${want.slice(0, 12)}…)`);
    }
    const staging = `${dir}.partial`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const archive = join(staging, "runner.tar.gz");
    writeFileSync(archive, bytes);
    const unpacked = this.run("tar", ["xzf", archive, "-C", staging]);
    if (!unpacked.ok) throw new Error(`the runner package could not be unpacked: ${lastLine(unpacked.stderr)}`);
    rmSync(archive);
    // Its own OS libraries, once: GitHub's script, for this distribution.
    const deps = this.sudo(["./bin/installdependencies.sh"], staging);
    if (!deps.ok) this.options.log(`the runner's dependencies script said: ${lastLine(deps.stderr || deps.stdout)}`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
    this.options.log(`GitHub's runner ${release.version} downloaded${release.digest ? ", its checksum checked" : ""}.`);
    return dir;
  }

  private async latestRelease(): Promise<RunnerRelease> {
    const res = await this.fetchImpl("https://api.github.com/repos/actions/runner/releases/latest", {
      headers: { accept: "application/vnd.github+json", "user-agent": "shipyard-fleet" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`GitHub would not say which runner is newest (${res.status})`);
    const body = await res.json() as { tag_name?: string; assets?: Array<{ name?: string; browser_download_url?: string; digest?: string | null }> };
    const version = String(body.tag_name ?? "").replace(/^v/, "");
    const name = `actions-runner-linux-${this.arch}-${version}.tar.gz`;
    const asset = (body.assets ?? []).find((candidate) => candidate.name === name);
    if (!version || !asset?.browser_download_url) throw new Error(`GitHub's newest runner has no package ${name}`);
    return {
      version,
      url: asset.browser_download_url,
      digest: typeof asset.digest === "string" && asset.digest.startsWith("sha256:") ? asset.digest : null,
    };
  }
}

function lastLine(text: string): string {
  const lines = text.trim().split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return (lines.at(-1) ?? "no reason given").slice(0, 240);
}
