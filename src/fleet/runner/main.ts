#!/usr/bin/env node
/**
 * A runner member (design/RUNNERS.md): what its service runs, in place of the
 * engine pool a coder runs (`tools/fleet-runner.mjs` starts this for a machine
 * enrolled with `--runner`).
 *
 * It is a fleet member like any other — it says who it is, keeps itself on
 * Shipyard's commit, measures its machine and reports it, and stops when it is
 * retired — whose cylinders are GitHub Actions runners rather than engines.
 * It keeps them as Shipyard says (keeper.ts), now, every minute, and whenever
 * its configuration changes.
 *
 * It says nothing of the jobs its runners run: GitHub tells Shipyard of them,
 * and Shipyard draws them as this member's (src/platform/runners.ts).
 *
 * It exits with RESTART_EXIT_CODE to be started again — on a new commit, or to
 * take a new number of runners — and with 0 when it was retired. Neither
 * touches a job: the runners are services of their own.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "../../event-emitter.js";
import { FleetMember, NotEnrolled } from "../member.js";
import { defaultHome } from "../machine.js";
import { RESTART_EXIT_CODE } from "../update.js";
import { RunnerKeeper } from "./keeper.js";

/** How often the runners are looked over when nothing has changed. */
const KEEP_EVERY_MS = 60_000;

const stamp = (): string => new Date().toISOString().replace("T", " ").slice(0, 19);
const write = (line: string): void => { process.stdout.write(`[${stamp()}] ${line}\n`); };

async function main(): Promise<number> {
  const home = defaultHome();
  const root = join(home, "runners");
  // Its disk is measured from the start: where the runners' checkouts and caches are.
  mkdirSync(root, { recursive: true });
  const emitter = new EventEmitter();

  let member: FleetMember;
  try {
    member = new FleetMember({ emitter, log: write, home, diskPath: root });
  } catch (error) {
    if (error instanceof NotEnrolled) {
      write(error.message);
      return 0;
    }
    throw error;
  }
  write(`runner member ${member.enrollment.name} (${member.enrollment.memberId}) of ${member.enrollment.platformUrl}`);

  try {
    if ((await member.join()).restart) return RESTART_EXIT_CODE;
  } catch (error) {
    if (error instanceof NotEnrolled) {
      write(error.message);
      return 0;
    }
    throw error;
  }

  const keeper = new RunnerKeeper({
    memberId: member.enrollment.memberId,
    root,
    tokens: { runnerToken: (kind) => member.platform.runnerToken(kind) },
    log: write,
    setNote: (code, message) => member.setNote(code, message),
  });

  let exitCode: number | null = null;
  let wake: (() => void) | null = null;
  const finish = (code: number, reason: string): void => {
    if (exitCode !== null) return;
    exitCode = code;
    write(`${reason}: stopping. The runners go on running their jobs.`);
    wake?.();
  };
  member.start({
    // A runner member is assigned no repository: there is nothing to do when the list is said again.
    async reposChanged() {},
    restart: (reason) => finish(RESTART_EXIT_CODE, reason),
    stop: (reason) => finish(0, reason),
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => finish(1, `${signal}`));
  }

  while (exitCode === null) {
    const config = member.config;
    if (config.kind !== undefined && config.kind !== "runner") {
      // Enrolled again as a coder on another machine's say-so, or the platform disagrees: not this process's to be.
      write("Shipyard says this member is not a runner: enroll it again with --runner, or run  npm run fleet  as a coder.");
      finish(0, "not a runner member");
      break;
    }
    await keeper.reconcile(config).catch((error) => {
      write(`keeping the runners: ${error instanceof Error ? error.message : String(error)}`);
    });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, KEEP_EVERY_MS);
      wake = () => { clearTimeout(timer); resolve(); };
    });
    wake = null;
  }

  await member.finish().catch((error: unknown) => {
    write(`finishing: ${error instanceof Error ? error.message : String(error)}`);
  });
  return exitCode ?? 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    write(`the runner member stopped: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exit(1);
  },
);
