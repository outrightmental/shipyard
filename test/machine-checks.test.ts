import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import {
  calendarEveryMs,
  checkMachine,
  keyringKind,
  LOG_CAP_FILE,
  LOGROTATE_CRON_FILE,
  LOGROTATE_TIMER_DROP_IN,
  logsSizeCapped,
  rootFixScript,
  sleepsWhenIdle,
  type MachineFacts,
} from "../src/fleet/machine-checks.js";

const GIB = 1024 ** 3;
const MINUTE = 60_000;

/** The fleet member whose disk filled: 8 GB, rsyslog's logs rotated weekly by a daily timer, an encrypted login keyring. */
function filledMachine(overrides: Partial<MachineFacts> = {}): MachineFacts {
  return {
    platform: "linux",
    totalMemoryBytes: 8_074_297_344,
    memoryPerCylinderBytes: 1.5 * GIB,
    checkoutsFreeBytes: 181 * GIB,
    minFreeDiskBytes: 10 * GIB,
    plainSystemLogs: ["/var/log/syslog", "/var/log/auth.log"],
    systemLogsSizeCapped: false,
    logrotateEveryMs: 24 * 60 * MINUTE,
    logrotateRunBy: "systemd",
    loginKeyring: "encrypted",
    sleepsWhenIdle: false,
    ...overrides,
  };
}

const byId = (facts: MachineFacts) => Object.fromEntries(checkMachine(facts).map((check) => [check.id, check]));

test("the machine whose disk filled: its logs are put right as root, its keyring is the person's to unlock, and its memory caps its cylinders", () => {
  const checks = byId(filledMachine());
  assert.equal(checks["memory"]?.status, "ok");
  assert.match(checks["memory"]!.line, /^7\.5 GB of memory holds 3 cylinder\(s\) at 1\.5 GB each/);
  assert.equal(checks["disk"]?.status, "ok");
  assert.equal(checks["sleep"]?.status, "ok");

  const logs = checks["system-logs"]!;
  assert.equal(logs.status, "fixable");
  assert.match(logs.line, /\/var\/log\/syslog, \/var\/log\/auth\.log are rotated only on their schedule, whatever their size, and logrotate runs every 1 day\(s\)/);
  assert.deepEqual(logs.fix?.rootFiles.map((file) => file.path), [LOG_CAP_FILE, LOGROTATE_TIMER_DROP_IN]);
  assert.match(logs.fix!.rootFiles[0]!.content, /^maxsize 256M$/m);
  assert.match(logs.fix!.rootFiles[1]!.content, /^OnCalendar=$\n^OnCalendar=\*:0\/15$/m, "the daily schedule is cleared, not added to");
  assert.deepEqual(logs.fix?.rootCommands, [["systemctl", "daemon-reload"], ["systemctl", "restart", "logrotate.timer"]]);

  const keyring = checks["login-keyring"]!;
  assert.equal(keyring.status, "needs-you");
  assert.ok(keyring.steps?.some((step) => /Change Password/.test(step)));
});

test("a machine already put right has nothing to do, and running the checks again changes nothing", () => {
  const fine = filledMachine({ systemLogsSizeCapped: true, logrotateEveryMs: 15 * MINUTE, loginKeyring: "plain" });
  const checks = checkMachine(fine);
  assert.deepEqual(checks.map((check) => check.status), ["ok", "ok", "ok", "ok", "ok"]);
  assert.equal(rootFixScript(checks), null);
});

test("only what is missing is written: a cap already there is kept, and a schedule already frequent is left", () => {
  assert.deepEqual(
    byId(filledMachine({ systemLogsSizeCapped: true }))["system-logs"]?.fix?.rootFiles.map((file) => file.path),
    [LOGROTATE_TIMER_DROP_IN],
  );
  const capOnly = byId(filledMachine({ logrotateEveryMs: 10 * MINUTE }))["system-logs"]?.fix;
  assert.deepEqual(capOnly?.rootFiles.map((file) => file.path), [LOG_CAP_FILE]);
  assert.deepEqual(capOnly?.rootCommands, [], "no timer to reload");
  // Run by cron, not a systemd timer: a cron file of its own.
  assert.deepEqual(
    byId(filledMachine({ logrotateRunBy: "cron" }))["system-logs"]?.fix?.rootFiles.map((file) => file.path),
    [LOG_CAP_FILE, LOGROTATE_CRON_FILE],
  );
});

test("system logs: the journal alone keeps itself to a size, and logrotate missing is a person's to install", () => {
  assert.equal(byId(filledMachine({ plainSystemLogs: [] }))["system-logs"]?.status, "ok");
  const missing = byId(filledMachine({ systemLogsSizeCapped: null }))["system-logs"]!;
  assert.equal(missing.status, "needs-you");
  assert.match(missing.steps![0]!, /install logrotate/);
});

test("a disk below min_free_disk_gb is a person's to clear; no GNOME keyring is nothing to check", () => {
  const checks = byId(filledMachine({ checkoutsFreeBytes: 4 * GIB, loginKeyring: "none" }));
  assert.equal(checks["disk"]?.status, "needs-you");
  assert.equal(checks["login-keyring"], undefined);
});

test("sleep is put right on every system: as the user on Linux and Windows, as root on a Mac", () => {
  assert.deepEqual(byId(filledMachine({ sleepsWhenIdle: true }))["sleep"]?.fix?.userCommands, [
    ["gsettings", "set", "org.gnome.settings-daemon.plugins.power", "sleep-inactive-ac-type", "nothing"],
  ]);
  const mac = byId({ ...filledMachine({ platform: "darwin", sleepsWhenIdle: true }) });
  assert.deepEqual(mac["sleep"]?.fix?.rootCommands, [["pmset", "-c", "sleep", "0"]]);
  assert.equal(mac["system-logs"], undefined, "a Mac keeps its own logs to a size");
  assert.equal(mac["login-keyring"], undefined);
  const windows = byId(filledMachine({ platform: "win32", sleepsWhenIdle: true }));
  assert.deepEqual(windows["sleep"]?.fix?.userCommands, [["powercfg", "/change", "standby-timeout-ac", "0"]]);
  assert.deepEqual(Object.keys(windows), ["memory", "disk", "sleep"]);
  // Where sleep cannot be read, it is not guessed at.
  assert.equal(byId(filledMachine({ sleepsWhenIdle: null }))["sleep"], undefined);
});

test("the root script writes each file whole and is valid shell", () => {
  const script = rootFixScript(checkMachine(filledMachine({ sleepsWhenIdle: true, platform: "linux" })))!;
  assert.match(script, /^set -eu$/m);
  assert.match(script, /^cat > \/etc\/logrotate\.d\/00-shipyard-log-cap <<'SHIPYARD_FILE_1'$/m);
  assert.match(script, /^systemctl restart logrotate\.timer$/m);
  assert.doesNotMatch(script, /gsettings/, "what the user can do is not done as root");
  const dir = mkdtempSync(join(os.tmpdir(), "shipyard-fix-"));
  try {
    const file = join(dir, "fix.sh");
    writeFileSync(file, script);
    assert.equal(spawnSync("sh", ["-n", file]).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reading the machine: logrotate's own dry run, a timer's schedule, the keyring's kind, the sleep setting", () => {
  const uncapped = [
    "rotating pattern: /var/log/syslog\n/var/log/auth.log\n weekly (4 rotations)\nempty log files are not rotated, old logs are removed\n",
    "rotating pattern: /var/log/apt/term.log\n monthly (12 rotations)\n",
  ].join("");
  assert.equal(logsSizeCapped(uncapped, ["/var/log/syslog", "/var/log/auth.log"]), false);
  const capped = "rotating pattern: /var/log/syslog\n/var/log/auth.log\n weekly (4 rotations)\nempty log files are not rotated, log files >= 268435456 are rotated earlier, old logs are removed\n";
  assert.equal(logsSizeCapped(capped, ["/var/log/syslog", "/var/log/auth.log"]), true);
  assert.equal(logsSizeCapped(capped, ["/var/log/syslog", "/var/log/messages"]), false, "a log no stanza names is not capped");
  assert.equal(logsSizeCapped(null, ["/var/log/syslog"]), null);
  // As logrotate 3.21 prints them: `size 1M` caps; `minsize 1M` on a weekly schedule does not.
  const sized = "rotating pattern: /var/log/syslog  1048576 bytes (4 rotations)\nempty log files are not rotated, old logs are removed\nconsidering log /var/log/syslog\n";
  assert.equal(logsSizeCapped(sized, ["/var/log/syslog"]), true);
  const minsized = "rotating pattern: /var/log/syslog  weekly (4 rotations)\nempty log files are not rotated, only log files >= 1048576 bytes are rotated, old logs are removed\nconsidering log /var/log/syslog\n";
  assert.equal(logsSizeCapped(minsized, ["/var/log/syslog"]), false);

  const quarterHour = [
    "  Original form: *:0/15",
    "    Next elapse: Sat 2026-12-12 03:30:00 PST",
    "       (in UTC): Sat 2026-12-12 11:30:00 UTC",
    "   Iteration #2: Sat 2026-12-12 03:45:00 PST",
    "       (in UTC): Sat 2026-12-12 11:45:00 UTC",
  ].join("\n");
  assert.equal(calendarEveryMs(quarterHour), 15 * MINUTE);
  // A machine whose own zone is UTC prints no "(in UTC):" lines.
  const dailyInUtc = [
    "  Original form: daily",
    "Normalized form: *-*-* 00:00:00",
    "    Next elapse: Sun 2026-12-13 00:00:00 UTC",
    "       From now: 12h left",
    "   Iteration #2: Mon 2026-12-14 00:00:00 UTC",
    "       From now: 1 day 12h left",
  ].join("\n");
  assert.equal(calendarEveryMs(dailyInUtc), 24 * 60 * MINUTE);
  assert.equal(calendarEveryMs(null), null);

  assert.equal(keyringKind(Buffer.from("GnomeKeyring\n\r\0\n")), "encrypted");
  assert.equal(keyringKind(Buffer.from("[keyring]\ndisplay-name=Login\n")), "plain");
  assert.equal(keyringKind(null), "none");

  assert.equal(sleepsWhenIdle("linux", "'nothing'\n"), false);
  assert.equal(sleepsWhenIdle("linux", "'suspend'\n"), true);
  assert.equal(sleepsWhenIdle("darwin", "Battery Power:\n sleep                1\nAC Power:\n displaysleep         10\n sleep                0\n"), false);
  assert.equal(sleepsWhenIdle("darwin", "AC Power:\n sleep                30\n"), true);
  assert.equal(sleepsWhenIdle("win32", "    Current AC Power Setting Index: 0x00000000\n    Current DC Power Setting Index: 0x00000384\n"), false);
  assert.equal(sleepsWhenIdle("win32", "    Current AC Power Setting Index: 0x00000708\n"), true);
  assert.equal(sleepsWhenIdle("linux", null), null);
});
