import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { formatBytes } from "../fs-utils.js";
import { cylinderCeilingForMemory, MEMORY_RESERVED_BYTES } from "../memory-guard.js";

/**
 * What a fleet member's machine must be for the member to run well, and what
 * puts it right where it is not (`npm run enroll`, every time it is run).
 *
 * Each check is learned from a machine that went wrong. One with 8 GB and six
 * cylinders ran out of memory. The out-of-memory killer took its desktop's
 * session bus down, and a keyring daemon that started again, locked, could
 * ask for its password on no screen. Every ask leaked a file descriptor until
 * none were left. Its next login set it logging the same line twenty thousand
 * times a second, to system logs that nothing kept to a size, and they filled
 * the disk overnight.
 *
 * The checks are worked out from facts read once (`readMachineFacts`), so a
 * test can give them any machine. Each says what it found and is one of:
 *
 *   ok          nothing to do;
 *   fixable     the script can put it right: as this user, or as root with
 *               the person's own sudo, after showing exactly what it will run;
 *   needs-you   only a person can, and the steps say how.
 *
 * Running them again on a machine already put right finds nothing to do.
 */

export type CheckStatus = "ok" | "fixable" | "needs-you";

export interface MachineFix {
  /** Files to write as root: whole files of Shipyard's own, never one a package owns. */
  rootFiles: Array<{ path: string; content: string }>;
  /** Commands to run as root once the files are written. */
  rootCommands: string[][];
  /** Commands to run as this user. */
  userCommands: string[][];
}

export interface MachineCheck {
  id: "memory" | "disk" | "system-logs" | "login-keyring" | "sleep";
  status: CheckStatus;
  /** What was found, in a line. */
  line: string;
  /** What putting it right does, in a line, when it is fixable. */
  fixLine?: string;
  fix?: MachineFix;
  /** What a person does, step by step, when it needs one. */
  steps?: string[];
}

/** What the checks read of the machine. */
export interface MachineFacts {
  platform: NodeJS.Platform;
  totalMemoryBytes: number;
  /** `memory_per_cylinder_gb` in bytes; 0 when the guard is off. */
  memoryPerCylinderBytes: number;
  /** Free space on the disk the checkouts are on; null when it cannot be read. */
  checkoutsFreeBytes: number | null;
  /** `min_free_disk_gb` in bytes. */
  minFreeDiskBytes: number;
  /** The plain-file system logs a syslog daemon writes, of those that fill a disk: none where the journal is the only log. */
  plainSystemLogs: string[];
  /** Whether logrotate rotates those logs once they pass a size; null when logrotate is not here. */
  systemLogsSizeCapped: boolean | null;
  /** How often logrotate runs, in millis; null when that cannot be told. */
  logrotateEveryMs: number | null;
  /** What runs logrotate: its systemd timer, cron, or neither found. */
  logrotateRunBy: "systemd" | "cron" | null;
  /** This user's GNOME login keyring: absent, kept in plain text (opens with no password), or encrypted. */
  loginKeyring: "none" | "plain" | "encrypted";
  /** Whether the machine goes to sleep when idle on mains power; null when that cannot be told here. */
  sleepsWhenIdle: boolean | null;
}

/** Logs that rotate once past this, however rarely their own stanza rotates them. */
export const SYSTEM_LOG_MAX_BYTES = 256 * 1024 ** 2;
/** How often logrotate runs, so a log past its size is rotated within this. */
export const LOGROTATE_EVERY_MS = 15 * 60_000;

export const LOG_CAP_FILE = "/etc/logrotate.d/00-shipyard-log-cap";
export const LOGROTATE_TIMER_DROP_IN = "/etc/systemd/system/logrotate.timer.d/shipyard.conf";
export const LOGROTATE_CRON_FILE = "/etc/cron.d/shipyard-logrotate";

/**
 * Read before every stanza in /etc/logrotate.d (its name sorts first), so its
 * `maxsize` is the default every stanza after it starts from: each log is
 * rotated once it is past the size, as well as on its own schedule.
 */
export const LOG_CAP_CONTENT = `# Written by Shipyard's fleet enrollment (npm run enroll). Read before every
# other file here, so it is the default for every log they rotate: each is
# rotated once it is past 256 MB, as well as on its own schedule. A stanza
# that sets its own maxsize keeps it. Delete this file to undo it.
maxsize 256M
`;

export const LOGROTATE_TIMER_CONTENT = `# Written by Shipyard's fleet enrollment (npm run enroll): run logrotate every
# 15 minutes, not once a day, so a log past its maxsize is rotated within 15
# minutes rather than the next day. Delete this file to undo it.
[Timer]
OnCalendar=
OnCalendar=*:0/15
AccuracySec=1min
RandomizedDelaySec=0
`;

export const LOGROTATE_CRON_CONTENT = `# Written by Shipyard's fleet enrollment (npm run enroll): run logrotate every
# 15 minutes, so a log past its maxsize is rotated within 15 minutes rather
# than the next day. Delete this file to undo it.
*/15 * * * * root test -x /usr/sbin/logrotate && /usr/sbin/logrotate /etc/logrotate.conf
`;

/** Every check, in the order they are shown. Checks that do not apply to this machine are left out. */
export function checkMachine(facts: MachineFacts): MachineCheck[] {
  return [
    memoryCheck(facts),
    diskCheck(facts),
    systemLogsCheck(facts),
    loginKeyringCheck(facts),
    sleepCheck(facts),
  ].filter((check): check is MachineCheck => check !== null);
}

function memoryCheck(facts: MachineFacts): MachineCheck {
  const memory = formatBytes(facts.totalMemoryBytes);
  if (facts.memoryPerCylinderBytes <= 0) {
    return {
      id: "memory",
      status: "ok",
      line: `${memory} of memory, and memory_per_cylinder_gb is 0: the member runs as many cylinders as the Fleet page asks, whatever its memory`,
    };
  }
  const ceiling = cylinderCeilingForMemory(facts.totalMemoryBytes, facts.memoryPerCylinderBytes);
  return {
    id: "memory",
    status: "ok",
    line:
      `${memory} of memory holds ${ceiling} cylinder(s) at ${formatBytes(facts.memoryPerCylinderBytes)} each, ` +
      `after ${formatBytes(MEMORY_RESERVED_BYTES)} for the system: the member runs no more than that, whatever the Fleet page asks, ` +
      `and starts no new work while less than one cylinder's worth is to be had`,
  };
}

function diskCheck(facts: MachineFacts): MachineCheck | null {
  if (facts.checkoutsFreeBytes === null || facts.minFreeDiskBytes <= 0) return null;
  const free = formatBytes(facts.checkoutsFreeBytes);
  if (facts.checkoutsFreeBytes >= facts.minFreeDiskBytes) {
    return { id: "disk", status: "ok", line: `${free} free on the disk the checkouts are on (keeps at least ${formatBytes(facts.minFreeDiskBytes)})` };
  }
  return {
    id: "disk",
    status: "needs-you",
    line: `only ${free} free on the disk the checkouts are on, below min_free_disk_gb (${formatBytes(facts.minFreeDiskBytes)}): the member would start no work`,
    steps: [
      "free some space on that disk: the member removes its own idle checkouts, so look elsewhere (on Linux,  sudo du -xh --max-depth=2 / | sort -h | tail  shows where it went)",
    ],
  };
}

function systemLogsCheck(facts: MachineFacts): MachineCheck | null {
  if (facts.platform !== "linux") return null;
  if (facts.plainSystemLogs.length === 0) {
    return { id: "system-logs", status: "ok", line: "the system log is the journal alone, which keeps itself to a size" };
  }
  const logs = facts.plainSystemLogs.join(", ");
  if (facts.systemLogsSizeCapped === null) {
    return {
      id: "system-logs",
      status: "needs-you",
      line: `${logs} are written, and logrotate is not here to keep them to a size`,
      steps: ["install logrotate (sudo apt install logrotate, or your system's own), then run this again"],
    };
  }
  const frequent = facts.logrotateEveryMs !== null && facts.logrotateEveryMs <= LOGROTATE_EVERY_MS;
  if (facts.systemLogsSizeCapped && frequent) {
    return {
      id: "system-logs",
      status: "ok",
      line: `${logs} are rotated once past a size, and logrotate runs every ${Math.round(facts.logrotateEveryMs! / 60_000)} minutes`,
    };
  }
  const fix: MachineFix = { rootFiles: [], rootCommands: [], userCommands: [] };
  const what: string[] = [];
  if (!facts.systemLogsSizeCapped) {
    fix.rootFiles.push({ path: LOG_CAP_FILE, content: LOG_CAP_CONTENT });
    what.push(`rotate every log once past ${formatBytes(SYSTEM_LOG_MAX_BYTES)} (${LOG_CAP_FILE})`);
  }
  if (!frequent) {
    if (facts.logrotateRunBy === "systemd") {
      fix.rootFiles.push({ path: LOGROTATE_TIMER_DROP_IN, content: LOGROTATE_TIMER_CONTENT });
      fix.rootCommands.push(["systemctl", "daemon-reload"], ["systemctl", "restart", "logrotate.timer"]);
      what.push(`run logrotate every 15 minutes (${LOGROTATE_TIMER_DROP_IN})`);
    } else {
      fix.rootFiles.push({ path: LOGROTATE_CRON_FILE, content: LOGROTATE_CRON_CONTENT });
      what.push(`run logrotate every 15 minutes (${LOGROTATE_CRON_FILE})`);
    }
  }
  const found = [
    facts.systemLogsSizeCapped ? null : "rotated only on their schedule, whatever their size",
    frequent ? null : facts.logrotateEveryMs === null ? "logrotate's schedule could not be read" : `logrotate runs every ${formatEvery(facts.logrotateEveryMs)}`,
  ].filter((part): part is string => part !== null);
  return {
    id: "system-logs",
    status: "fixable",
    line: `${logs} are ${found.join(", and ")}: a program logging in a loop fills the disk before they are next rotated`,
    fixLine: what.join("; "),
    fix,
  };
}

function loginKeyringCheck(facts: MachineFacts): MachineCheck | null {
  if (facts.platform !== "linux" || facts.loginKeyring === "none") return null;
  if (facts.loginKeyring === "plain") {
    return { id: "login-keyring", status: "ok", line: "the login keyring opens with no password, so nothing the member runs waits on it" };
  }
  return {
    id: "login-keyring",
    status: "needs-you",
    line:
      "the login keyring is locked by a password, which nobody is there to type: what the member's agents run that reads it " +
      "(gh, git's credential helper, a browser) asks on a screen no one watches, and a keyring daemon started again without " +
      "a desktop, after a crash, leaks a file descriptor at every ask until it can do nothing",
    steps: [
      "open Passwords and Keys (seahorse; if it is not here: sudo apt install seahorse)",
      "under Passwords, right-click Login and choose Change Password",
      "type its password (this user's login password, unless it was changed), leave the new one empty, and accept storing it unencrypted",
      "on a machine that does nothing but run Shipyard this is the usual choice; what the keyring holds is then readable to anyone who can read this user's files",
      "then run this again",
    ],
  };
}

function sleepCheck(facts: MachineFacts): MachineCheck | null {
  if (facts.sleepsWhenIdle === null) return null;
  if (!facts.sleepsWhenIdle) return { id: "sleep", status: "ok", line: "it never goes to sleep when idle on mains power" };
  const fix: MachineFix = { rootFiles: [], rootCommands: [], userCommands: [] };
  if (facts.platform === "linux") {
    fix.userCommands.push(["gsettings", "set", "org.gnome.settings-daemon.plugins.power", "sleep-inactive-ac-type", "nothing"]);
  } else if (facts.platform === "darwin") {
    fix.rootCommands.push(["pmset", "-c", "sleep", "0"]);
  } else if (facts.platform === "win32") {
    fix.userCommands.push(["powercfg", "/change", "standby-timeout-ac", "0"]);
  }
  return {
    id: "sleep",
    status: "fixable",
    line: "it goes to sleep when idle on mains power: a member asleep does no work, and Shipyard shows it offline",
    fixLine: "never sleep when idle on mains power (the display may still turn off)",
    fix,
  };
}

function formatEvery(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 120) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours % 24 === 0 ? `${hours / 24} day(s)` : `${hours} hours`;
}

// ── Putting it right ─────────────────────────────────────────────────────────

const shQuote = (value: string): string => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/**
 * One POSIX shell script that makes every root fix of `checks`, for a person
 * to read and run with their own sudo, or null when none needs root. Each
 * file is written whole, so running it twice does what running it once does.
 */
export function rootFixScript(checks: readonly MachineCheck[]): string | null {
  const files = checks.flatMap((check) => check.fix?.rootFiles ?? []);
  const commands = checks.flatMap((check) => check.fix?.rootCommands ?? []);
  if (files.length === 0 && commands.length === 0) return null;
  const lines = [
    "#!/bin/sh",
    "# Written by Shipyard's fleet enrollment (npm run enroll): what it puts right on",
    "# this machine as root. Run it with  sudo sh <this file>. Running it again does",
    "# nothing more.",
    "set -eu",
  ];
  files.forEach((file, index) => {
    const marker = `SHIPYARD_FILE_${index + 1}`;
    lines.push(
      "",
      `mkdir -p ${shQuote(dirname(file.path))}`,
      `cat > ${shQuote(file.path)} <<'${marker}'`,
      file.content.replace(/\n$/, ""),
      marker,
      `chmod 644 ${shQuote(file.path)}`,
    );
  });
  if (commands.length > 0) lines.push("", ...commands.map((command) => command.map(shQuote).join(" ")));
  lines.push("", 'echo "done: this machine is put right"', "");
  return lines.join("\n");
}

// ── Reading the machine ──────────────────────────────────────────────────────

/** Run a command, returning what it printed, or null when it is not there or fails. */
export type Run = (command: string, args: string[]) => string | null;

const run: Run = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 20_000, windowsHide: true });
  if (result.error) return null;
  // logrotate's dry run says everything on stderr, and exits non-zero as a user
  // that cannot switch to root, having said all it was asked.
  if (command === "logrotate") {
    const said = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    return said.includes("rotating pattern") ? said : null;
  }
  return result.status === 0 ? result.stdout : null;
};

/** The system logs that grow without end when something logs in a loop: written by a syslog daemon, not the journal. */
const PLAIN_SYSTEM_LOGS = ["/var/log/syslog", "/var/log/messages", "/var/log/auth.log", "/var/log/secure", "/var/log/kern.log"];

/**
 * Whether logrotate, as configured, rotates each of `logs` once it is past a
 * size: what its own dry run says of the stanza that names each. Null when
 * logrotate is not here to ask.
 */
export function logsSizeCapped(dryRun: string | null, logs: readonly string[]): boolean | null {
  if (dryRun === null) return null;
  const blocks = dryRun.split(/^rotating pattern: /m).slice(1);
  return logs.every((log) => {
    const block = blocks.find((text) => text.split(/\s+/).includes(log));
    // `maxsize` (rotated earlier than its schedule), or `size` in place of a
    // schedule, which logrotate prints after the paths as "<n> bytes (...)".
    // Not `minsize` ("only log files >= <n> bytes are rotated"): that only
    // holds a small log back, and caps nothing.
    return block !== undefined && /log files >= \d+ are rotated earlier|\s\d+ bytes \(/.test(block);
  });
}

/**
 * How often a systemd calendar spec comes round, in millis, from what
 * `systemd-analyze calendar --iterations=2` prints. Each time it prints is in
 * UTC either on an "(in UTC):" line after it or, on a machine whose own zone
 * is UTC (which prints no such line), on its own line.
 */
export function calendarEveryMs(output: string | null): number | null {
  if (output === null) return null;
  const times = [...output.matchAll(/: \w+ (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC$/gm)].map((m) => Date.parse(`${m[1]!.replace(" ", "T")}Z`));
  return times.length >= 2 && Number.isFinite(times[0]) && Number.isFinite(times[1]) ? times[1]! - times[0]! : null;
}

/** What kind of GNOME login keyring a file holds: an encrypted one begins with its magic, a plain one is text. */
export function keyringKind(head: Buffer | null): MachineFacts["loginKeyring"] {
  if (head === null || head.length === 0) return "none";
  if (head.subarray(0, 12).toString("latin1") === "GnomeKeyring") return "encrypted";
  return "plain";
}

/** Whether the machine sleeps when idle on mains power, from what the platform's own tool says; null when it cannot be told. */
export function sleepsWhenIdle(platform: NodeJS.Platform, said: string | null): boolean | null {
  if (said === null) return null;
  if (platform === "linux") {
    const value = /'([\w-]+)'/.exec(said)?.[1];
    return value === undefined ? null : value !== "nothing";
  }
  if (platform === "darwin") {
    // pmset -g custom: the "AC Power:" section's "sleep" line, in minutes; 0 is never.
    const ac = said.split(/^AC Power:/m)[1]?.split(/^\S.*Power:/m)[0] ?? "";
    const minutes = /^\s*sleep\s+(\d+)/m.exec(ac)?.[1];
    return minutes === undefined ? null : Number(minutes) !== 0;
  }
  if (platform === "win32") {
    // powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE: seconds; 0 is never.
    const index = /Current AC Power Setting Index:\s*0x([0-9a-f]+)/i.exec(said)?.[1];
    return index === undefined ? null : Number.parseInt(index, 16) !== 0;
  }
  return null;
}

function readHead(path: string, bytes: number): Buffer | null {
  try {
    return readFileSync(path).subarray(0, bytes);
  } catch {
    return null;
  }
}

function freeBytesOn(path: string): number | null {
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    const stats = statfsSync(at);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

/** Read what the checks need of this machine. Nothing here changes it. */
export function readMachineFacts(options: {
  checkoutRootDir: string;
  memoryPerCylinderBytes: number;
  minFreeDiskBytes: number;
  scratchDir: string;
  run?: Run;
  platform?: NodeJS.Platform;
}): MachineFacts {
  const exec = options.run ?? run;
  const platform = options.platform ?? os.platform();
  const facts: MachineFacts = {
    platform,
    totalMemoryBytes: os.totalmem(),
    memoryPerCylinderBytes: options.memoryPerCylinderBytes,
    checkoutsFreeBytes: freeBytesOn(options.checkoutRootDir),
    minFreeDiskBytes: options.minFreeDiskBytes,
    plainSystemLogs: [],
    systemLogsSizeCapped: null,
    logrotateEveryMs: null,
    logrotateRunBy: null,
    loginKeyring: "none",
    sleepsWhenIdle: null,
  };
  if (platform === "linux") {
    facts.plainSystemLogs = PLAIN_SYSTEM_LOGS.filter((log) => existsSync(log));
    if (facts.plainSystemLogs.length > 0) {
      // A state file of its own, so the dry run reads no one's and needs no root.
      const dryRun = exec("logrotate", ["-d", "-s", join(options.scratchDir, "logrotate-dry-run.state"), "/etc/logrotate.conf"]);
      facts.systemLogsSizeCapped = logsSizeCapped(dryRun, facts.plainSystemLogs);
      const calendar = exec("systemctl", ["show", "-p", "TimersCalendar", "--value", "logrotate.timer"]);
      const specs = [...(calendar ?? "").matchAll(/OnCalendar=([^;]+?)\s*;/g)].map((m) => m[1]!.trim());
      if (specs.length > 0) {
        facts.logrotateRunBy = "systemd";
        const everies = specs
          .map((spec) => calendarEveryMs(exec("systemd-analyze", ["calendar", "--iterations=2", spec])))
          .filter((ms): ms is number => ms !== null);
        facts.logrotateEveryMs = everies.length > 0 ? Math.min(...everies) : null;
      } else if (existsSync(LOGROTATE_CRON_FILE)) {
        facts.logrotateRunBy = "cron";
        facts.logrotateEveryMs = LOGROTATE_EVERY_MS;
      } else if (existsSync("/etc/cron.daily/logrotate")) {
        facts.logrotateRunBy = "cron";
        facts.logrotateEveryMs = 24 * 3_600_000;
      }
    }
    facts.loginKeyring = keyringKind(readHead(join(os.homedir(), ".local", "share", "keyrings", "login.keyring"), 16));
    facts.sleepsWhenIdle = sleepsWhenIdle(platform, exec("gsettings", ["get", "org.gnome.settings-daemon.plugins.power", "sleep-inactive-ac-type"]));
  } else if (platform === "darwin") {
    facts.sleepsWhenIdle = sleepsWhenIdle(platform, exec("pmset", ["-g", "custom"]));
  } else if (platform === "win32") {
    facts.sleepsWhenIdle = sleepsWhenIdle(platform, exec("powercfg", ["/query", "SCHEME_CURRENT", "SUB_SLEEP", "STANDBYIDLE"]));
  }
  return facts;
}
