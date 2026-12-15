#!/usr/bin/env node
/**
 * Enroll this machine as a Shipyard fleet member (#4), and keep it fit to be one.
 *
 *   npm run enroll -- --code enr_<hex> [--platform https://yard.outrightmental.com]
 *                     [--name <machine name>] [--home ~/.shipyard] [--no-service]
 *                     [--move-service] [--yes] [--dry-run]
 *   npm run enroll                      on a machine already enrolled: check it and put it right
 *
 * The code comes from the console (Fleet, Enroll a machine): it lasts fifteen
 * minutes and enrolls one machine, once. In order, the script:
 *
 *   1. looks at this machine: Node, git, the `claude` CLI and its login,
 *      whether this checkout can keep itself on Shipyard's commit, and what the
 *      machine must be for a member to run well (src/fleet/machine-checks.ts):
 *      memory for its cylinders, disk, system logs kept to a size, a login
 *      keyring that never waits on a password, no sleeping when idle;
 *   2. puts right what it can of that: as this user, and as root by a script
 *      it shows first and runs with the person's own sudo, in this terminal;
 *   3. redeems the code for this machine's token (<home>/token and
 *      <home>/fleet.json, readable only by this user); with no code, a machine
 *      already enrolled keeps the token it has;
 *   4. installs the member as a service and starts it: a sign-in script on
 *      Windows, a launchd agent on macOS, a systemd user unit on Linux. One
 *      already installed as it would be, and running, is left running;
 *   5. waits until Shipyard shows the machine online.
 *
 * Run it as often as you like: it changes only what is not yet right, and
 * ends by saying what, if anything, is left for a person to do.
 *
 * One fleet member is one machine and one Claude account: enroll a machine
 * signed in to the account it is to work with. It starts assigned to nothing,
 * and is given work in the console (Repositories).
 *
 * Run it again with a new code to enroll again: the machine stays the member
 * it was, with its name and its repositories, and its old token stops working.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { defaultCheckoutRootDir, validateClaudeAuth } from "../src/claude-agent.js";
import { resolveMinFreeDiskBytes } from "../src/env-config.js";
import { commandVersion, EnrollRefused, enrollMachine, waitUntilOnline } from "../src/fleet/enroll.js";
import { checkMachine, readMachineFacts, rootFixScript, type MachineCheck } from "../src/fleet/machine-checks.js";
import { checkoutCommit, defaultHome, hostInfo, readEnrollment, readToken, REPO_ROOT } from "../src/fleet/machine.js";
import { machineSettings } from "../src/fleet/member.js";
import { installService } from "../src/fleet/service.js";
import { fastForwardTo } from "../src/fleet/update.js";
import { resolveMemoryPerCylinderBytes } from "../src/memory-guard.js";
import { shortCommit } from "../src/shared/release.js";

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(`--${name}`);
const option = (name: string): string | null => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] ?? null : null;
};
const say = (line = ""): void => { process.stdout.write(`${line}\n`); };
const ok = (line: string): void => say(`  ok  ${line}`);
const warn = (line: string): void => say(`  !!  ${line}`);

const code = option("code") ?? process.env["SHIPYARD_ENROLL_CODE"] ?? null;
const home = option("home") ?? defaultHome();
const earlier = readEnrollment(home);
const earlierToken = readToken(home, {});
const enrolled = earlier !== null && earlierToken !== null;
const platformUrl = (option("platform") ?? process.env["SHIPYARD_PLATFORM_URL"] ?? earlier?.platformUrl ?? "https://yard.outrightmental.com").replace(/\/+$/, "");
const name = option("name");
const dryRun = flag("dry-run");

if (flag("help") || (!code && !enrolled)) {
  say("usage: npm run enroll -- --code enr_<hex> [--platform <url>] [--name <machine>] [--home <dir>] [--no-service] [--move-service] [--yes] [--dry-run]");
  say("       the code comes from the console: Fleet, Enroll a machine (it lasts fifteen minutes).");
  say("       on a machine already enrolled, run it with no code to check the machine and put it right.");
  process.exit(flag("help") ? 0 : 2);
}

say(`Shipyard enroll: ${name ?? earlier?.name ?? os.hostname()} -> ${platformUrl}${dryRun ? "  (dry run: nothing is changed)" : ""}`);
say(`  home:     ${home}`);
say(`  checkout: ${REPO_ROOT}`);

// 1. This machine.
say("\n1. This machine");
let ready = true;
const host = hostInfo();
if (Number(process.versions.node.split(".")[0]) >= 22) {
  ok(`Node ${process.versions.node} on ${host.platform}/${host.arch} (${host.cpus} cpus, ${host.totalMemoryMb} MB)`);
} else {
  warn(`Node ${process.versions.node}: a fleet member wants Node 22 or later`);
  ready = false;
}
const git = commandVersion("git");
if (git !== null) ok(git); else { warn("git was not found on the PATH: the member's engines cannot check anything out"); ready = false; }
const claude = commandVersion("claude");
if (claude !== null) ok(`claude ${claude}`); else { warn("the claude CLI was not found on the PATH: install Claude Code"); ready = false; }
const auth = await validateClaudeAuth();
if (auth.valid) {
  ok("the Claude CLI is logged in: this member works with that account's usage");
} else {
  warn(`the Claude CLI is not logged in (${auth.reason ?? "no credentials"}): run  claude login  as the account this member is to work with`);
  ready = false;
}
const commit = checkoutCommit();
const readiness = await fastForwardTo({ target: commit, dryRun: true }).catch(() => null);
if (!commit) {
  warn("this is not a git checkout: the member cannot keep itself on Shipyard's commit, and is updated by hand");
} else if (readiness && !readiness.ok) {
  warn(`on ${shortCommit(commit)}, but this checkout cannot update itself yet (${readiness.message}): the member will say so in Shipyard, and carry on with the commit it has`);
} else {
  ok(`on ${shortCommit(commit)}: this checkout keeps itself on the commit Shipyard runs`);
}
if (enrolled) ok(`already enrolled as ${earlier!.name} (${earlier!.memberId}): it stays that member${code ? ", with a new token" : ", with the token it has"}`);

const settings = machineSettings(home);
const scratchDir = join(home, "tmp");
mkdirSync(scratchDir, { recursive: true });
const readChecks = (): MachineCheck[] => checkMachine(readMachineFacts({
  checkoutRootDir: defaultCheckoutRootDir(),
  memoryPerCylinderBytes: resolveMemoryPerCylinderBytes(settings),
  minFreeDiskBytes: resolveMinFreeDiskBytes(settings),
  scratchDir,
}));
const showChecks = (checks: readonly MachineCheck[]): void => {
  for (const check of checks) {
    if (check.status === "ok") ok(check.line);
    else warn(check.line);
  }
};
let checks = readChecks();
showChecks(checks);

if (!ready) {
  say("\nNot enrolled: put right what is marked !! above and run this again.");
  if (code) say("The code is not spent.");
  process.exit(1);
}

// 2. Putting the machine right.
const fixable = checks.filter((check) => check.status === "fixable");
say("\n2. Putting this machine right");
if (fixable.length === 0) say("  nothing to put right that this script can");
if (fixable.length > 0) {
  for (const check of fixable) say(`  -   ${check.fixLine ?? check.line}`);
  const userCommands = fixable.flatMap((check) => check.fix?.userCommands ?? []);
  const script = rootFixScript(fixable);
  if (dryRun) {
    for (const command of userCommands) say(`  would run  ${command.join(" ")}`);
    if (script) say(`  would run, with sudo:\n\n${indent(script)}`);
  } else {
    for (const command of userCommands) {
      const result = spawnSync(command[0]!, command.slice(1), { stdio: "inherit", windowsHide: true });
      if (result.status === 0) ok(command.join(" "));
      else warn(`${command.join(" ")} did not succeed`);
    }
    if (script) {
      const file = join(home, "machine-fix.sh");
      writeFileSync(file, script, { mode: 0o644 });
      say(`  as root, this script (${file}):\n\n${indent(script)}`);
      if (await agreed(`  Run it now with sudo? You type your own password, here. [Y/n] `)) {
        // The script as shown, from memory, never the file: nothing that can
        // write this user's files can change what runs as root in between.
        // sudo asks for the password on the terminal, not on stdin.
        const result = spawnSync("sudo", ["sh", "-s"], { input: script, stdio: ["pipe", "inherit", "inherit"] });
        if (result.status === 0) ok("run as root");
        else warn(`it did not finish (${result.error?.message ?? `exit ${result.status}`}): run  sudo sh ${file}  yourself, then this again`);
      } else {
        say(`  not run: run  sudo sh ${file}  yourself, then this again`);
      }
    }
    say("\n  looked at again:");
    checks = readChecks();
    showChecks(checks.filter((check) => fixable.some((before) => before.id === check.id)));
  }
}

// 3. Enroll.
say(`\n3. ${code ? "Enrolling at Shipyard" : "Its enrollment"}`);
let token: string | null = earlierToken;
if (!code) {
  ok(`kept: ${earlier!.name} (${earlier!.memberId}), with the token it has`);
} else if (dryRun) {
  say(`  would redeem the code at ${platformUrl}/enroll, then write ${home}/token and ${home}/fleet.json`);
  token = null;
} else {
  try {
    const outcome = await enrollMachine({ platformUrl, code, name, home, host, commit });
    token = readToken(home, {});
    ok(`${outcome.reenrolled ? "enrolled again" : "enrolled"} as ${outcome.name} (${outcome.memberId})`);
    ok(`token written to ${outcome.files.token}`);
    if (!outcome.reenrolled) say("      it is assigned no repository yet: give it work in the console, on the Repositories page");
  } catch (error) {
    if (error instanceof EnrollRefused) {
      warn(`enrollment refused (${error.code}): ${error.message}`);
      if (error.remedy) say(`      ${error.remedy}`);
    } else {
      warn(`enrollment failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exit(1);
  }
}

// 4. The service.
say("\n4. The member as a service");
let running = false;
let serviceLeft: string | null = null;
if (flag("no-service")) {
  say("  skipped (--no-service): run it yourself with  npm run fleet");
} else {
  const service = installService({ home, dryRun, move: flag("move-service") });
  if (service.planned) {
    say(`  would write ${service.files.join(", ")} and start it, unless it is already installed so and running`);
  } else if (service.elsewhere) {
    warn(`${service.kind}: left as it is`);
    serviceLeft = `the member runs from another checkout (${service.elsewhere})`;
  } else if (service.unchanged) {
    ok(`${service.kind}: ${service.files.join(", ")} is already as it should be, and the member is running: left running`);
    running = true;
  } else if (service.installed) {
    ok(`${service.kind}: ${service.files.join(", ")} written, and the member started (one already running finishes what its agents are doing first)`);
    running = true;
  } else {
    warn(`${service.kind}: the member was not started`);
    serviceLeft = "the member was not started as a service";
  }
  for (const hint of service.hints) say(`      ${hint}`);
}

// 5. Online?
say("\n5. Shipyard's view");
if (token && running) {
  say("  waiting for the member to report (it installs nothing new if this checkout already has its dependencies)…");
  if (await waitUntilOnline({ platformUrl, token, timeoutMs: 180_000 })) {
    ok("online: the console's Fleet page shows it, and its own dashboard opens in this machine's browser");
  } else {
    warn("not online yet: look at the member's log (above); the console's Fleet page shows it when it reports");
  }
} else if (token && !dryRun) {
  say("  start the member, and the console's Fleet page shows it online");
} else {
  say("  (dry run)");
}

// What is left.
const fixFile = join(home, "machine-fix.sh");
const left = [
  ...checks.filter((check) => check.status !== "ok").map((check) => ({
    line: check.line,
    steps: check.status === "fixable"
      ? (check.fix?.rootFiles.length || check.fix?.rootCommands.length
        ? [`run  sudo sh ${fixFile}  (it is shown above)`]
        : [`run  ${(check.fix?.userCommands ?? []).map((command) => command.join(" ")).join("  and  ")}`])
      : check.steps ?? [],
  })),
  ...(serviceLeft ? [{ line: serviceLeft, steps: [] as string[] }] : []),
];
if (dryRun || left.length === 0) {
  say(dryRun ? "\nDone (dry run)." : "\nDone: this machine is ready.");
  process.exit(0);
}
say(`\nDone, but ${left.length} thing(s) are left for you to put right on this machine:`);
for (const item of left) {
  say(`\n  !!  ${item.line}`);
  for (const [index, step] of (item.steps ?? []).entries()) say(`      ${index + 1}. ${step}`);
}
say("\nThen run  npm run enroll  again: it checks everything again and changes only what is not yet right.");
process.exit(1);

function indent(text: string): string {
  return text.trimEnd().split("\n").map((line) => `      ${line}`).join("\n") + "\n";
}

/** Whether the person agrees, asked in this terminal; yes with --yes, and no where nobody can be asked. */
async function agreed(question: string): Promise<boolean> {
  if (flag("yes")) return true;
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}
