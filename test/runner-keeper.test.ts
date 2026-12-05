import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { NOTE_RUNNERS, RunnerKeeper, runnerArch, type Run } from "../src/fleet/runner/keeper.js";

/**
 * A runner member keeping its runners (#55), with every command it would run
 * and every request it would make to GitHub played here.
 */

const PACKAGE = Buffer.from("not really a tarball");
const DIGEST = `sha256:${createHash("sha256").update(PACKAGE).digest("hex")}`;
const RUNNER = { org: "acme", labels: ["om-ubuntu", "shipyard"], group: "Default" };

interface Harness {
  keeper: RunnerKeeper;
  root: string;
  commands: string[];
  notes: Map<string, string | null>;
  tokens: string[];
  busy: Set<number>;
  inactive: Set<string>;
}

function harness(options: { digest?: string | null; sudo?: boolean } = {}): Harness {
  const root = mkdtempSync(join(os.tmpdir(), "shipyard-runners-"));
  const commands: string[] = [];
  const notes = new Map<string, string | null>();
  const tokens: string[] = [];
  const busy = new Set<number>();
  const inactive = new Set<string>();
  const ok = { ok: true, stdout: "", stderr: "" };

  const fake: Run = (command, args, opts = {}) => {
    const cwd = opts.cwd ?? "";
    const line = [command, ...args].join(" ");
    commands.push(cwd ? `${line}  @${cwd.slice(root.length)}` : line);
    if (command === "tar") {
      // The package, unpacked: what config.sh and svc.sh would be.
      writeFileSync(join(args[3]!, "config.sh"), "#!/bin/sh\n");
      return ok;
    }
    if (command === "./config.sh" && args[0] === "remove") {
      rmSync(join(cwd, ".runner"), { force: true });
      return ok;
    }
    if (command === "./config.sh") {
      writeFileSync(join(cwd, ".runner"), "{}");
      return ok;
    }
    if (command === "sudo") {
      if (options.sudo === false) return { ok: false, stdout: "", stderr: "sudo: a password is required" };
      if (args[1] === "./svc.sh" && args[2] === "install") {
        writeFileSync(join(cwd, ".service"), `actions.runner.acme.${cwd.split("/").at(-1)}.service\n`);
      }
      if (args[1] === "./svc.sh" && args[2] === "uninstall") rmSync(join(cwd, ".service"), { force: true });
      return ok;
    }
    if (command === "systemctl") return { ...ok, ok: !inactive.has(args[2]!) };
    if (command === "pgrep") {
      const index = Number(args[1]!.slice(root.length + 1).split("/")[0]);
      return { ...ok, ok: busy.has(index) };
    }
    return ok;
  };

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/repos/actions/runner/releases/latest")) {
      return Response.json({
        tag_name: "v2.330.0",
        assets: [{
          name: "actions-runner-linux-x64-2.330.0.tar.gz",
          browser_download_url: "https://example.test/runner.tar.gz",
          digest: options.digest === undefined ? DIGEST : options.digest,
        }],
      });
    }
    if (url === "https://example.test/runner.tar.gz") return new Response(PACKAGE);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const keeper = new RunnerKeeper({
    memberId: "m_abc12",
    root,
    tokens: {
      async runnerToken(kind) {
        tokens.push(kind);
        return { token: kind === "registration" ? "AREG" : "AREM", org: "acme" };
      },
    },
    log: () => undefined,
    setNote: (code, message) => { notes.set(code, message); },
    user: "gha",
    run: fake,
    fetchImpl,
    platform: "linux",
    arch: "x64",
  });
  return { keeper, root, commands, notes, tokens, busy, inactive };
}

test("GitHub's runner package is had for x64 and arm64, and nothing else", () => {
  assert.equal(runnerArch("x64"), "x64");
  assert.equal(runnerArch("arm64"), "arm64");
  assert.equal(runnerArch("ia32"), null);
});

test("as many runners as Shipyard says are registered under the member's names, and run as services", async () => {
  const h = harness();
  await h.keeper.reconcile({ maxConcurrency: 2, runner: RUNNER });

  assert.deepEqual(h.keeper.slots().map((slot) => [slot.index, slot.name, slot.configured, slot.unit]), [
    [1, "shipyard-m_abc12-1", true, "actions.runner.acme.1.service"],
    [2, "shipyard-m_abc12-2", true, "actions.runner.acme.2.service"],
  ]);
  const registered = h.commands.filter((line) => line.startsWith("./config.sh --unattended"));
  assert.equal(registered.length, 2);
  assert.ok(registered[0]!.includes("--url https://github.com/acme --token AREG --name shipyard-m_abc12-1 --labels om-ubuntu,shipyard --runnergroup Default --work _work --replace"));
  assert.ok(h.commands.includes("sudo -n ./svc.sh install gha  @/1"));
  assert.ok(h.commands.includes("sudo -n ./svc.sh start  @/2"));
  // The package is downloaded and unpacked once, for both.
  assert.equal(h.commands.filter((line) => line.startsWith("tar ")).length, 1);
  assert.equal(h.notes.get(NOTE_RUNNERS), null);
  rmSync(h.root, { recursive: true, force: true });
});

test("a runner whose service stopped is started again, and one already running is left alone", async () => {
  const h = harness();
  await h.keeper.reconcile({ maxConcurrency: 2, runner: RUNNER });
  h.commands.length = 0;
  h.inactive.add("actions.runner.acme.2.service");
  await h.keeper.reconcile({ maxConcurrency: 2, runner: RUNNER });
  assert.deepEqual(h.commands.filter((line) => line.startsWith("sudo")), ["sudo -n systemctl start actions.runner.acme.2.service"]);
  rmSync(h.root, { recursive: true, force: true });
});

test("a runner past the number is taken away once it runs no job, and not before", async () => {
  const h = harness();
  await h.keeper.reconcile({ maxConcurrency: 2, runner: RUNNER });
  h.busy.add(2);
  await h.keeper.reconcile({ maxConcurrency: 1, runner: RUNNER });
  assert.ok(existsSync(join(h.root, "2")), "busy: kept until its job ends");
  assert.deepEqual(h.tokens, ["registration", "registration"]);

  h.busy.clear();
  await h.keeper.reconcile({ maxConcurrency: 1, runner: RUNNER });
  assert.ok(!existsSync(join(h.root, "2")));
  assert.deepEqual(h.tokens.at(-1), "remove");
  assert.ok(h.commands.includes("./config.sh remove --token AREM  @/2"));
  assert.deepEqual(h.keeper.slots().map((slot) => slot.index), [1]);
  rmSync(h.root, { recursive: true, force: true });
});

test("a package whose checksum is not GitHub's is not used, and the member says so", async () => {
  const h = harness({ digest: `sha256:${"0".repeat(64)}` });
  await h.keeper.reconcile({ maxConcurrency: 1, runner: RUNNER });
  assert.match(String(h.notes.get(NOTE_RUNNERS)), /checksum is not GitHub's/);
  assert.ok(!h.commands.some((line) => line.startsWith("./config.sh")));
  rmSync(h.root, { recursive: true, force: true });
});

test("without passwordless sudo, the member says what it needs", async () => {
  const h = harness({ sudo: false });
  await h.keeper.reconcile({ maxConcurrency: 1, runner: RUNNER });
  assert.match(String(h.notes.get(NOTE_RUNNERS)), /passwordless sudo/);
  rmSync(h.root, { recursive: true, force: true });
});

test("with nowhere to register runners, nothing is done and the member says why", async () => {
  const h = harness();
  await h.keeper.reconcile({ maxConcurrency: 2, runner: null });
  assert.match(String(h.notes.get(NOTE_RUNNERS)), /connect it to GitHub/);
  assert.equal(h.commands.length, 0);
  assert.ok(!existsSync(join(h.root, "1")));
  rmSync(h.root, { recursive: true, force: true });
});

test("the runners are set up again from the package a later reconcile finds unpacked", async () => {
  const h = harness();
  await h.keeper.reconcile({ maxConcurrency: 1, runner: RUNNER });
  assert.ok(readFileSync(join(h.root, ".package", "2.330.0", "config.sh"), "utf8").startsWith("#!"));
  await h.keeper.reconcile({ maxConcurrency: 2, runner: RUNNER });
  assert.equal(h.commands.filter((line) => line.startsWith("tar ")).length, 1);
  rmSync(h.root, { recursive: true, force: true });
});
