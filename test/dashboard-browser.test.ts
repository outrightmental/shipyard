import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import {
  findKioskBrowser,
  kioskArgs,
  kioskProfileDir,
  openDashboard,
  resolveDashboardFullscreen,
  type KioskBrowser,
} from "../src/dashboard-browser.js";

const existing = (...files: string[]) => (file: string) => files.includes(file);

test("a fleet member's dashboard opens fullscreen by default, and nothing else's does", () => {
  assert.equal(resolveDashboardFullscreen({ argv: ["--fleet"], setting: undefined, fleet: true }), true);
  assert.equal(resolveDashboardFullscreen({ argv: [], setting: undefined, fleet: false }), false);
});

test("dashboard_fullscreen says otherwise, and --fullscreen / --windowed win over it", () => {
  assert.equal(resolveDashboardFullscreen({ argv: [], setting: false, fleet: true }), false);
  assert.equal(resolveDashboardFullscreen({ argv: [], setting: true, fleet: false }), true);
  assert.equal(resolveDashboardFullscreen({ argv: ["--windowed"], setting: true, fleet: true }), false);
  assert.equal(resolveDashboardFullscreen({ argv: ["--fullscreen"], setting: false, fleet: false }), true);
  assert.equal(resolveDashboardFullscreen({ argv: ["--fullscreen", "--windowed"], setting: undefined, fleet: true }), false, "the last flag wins");
  assert.equal(resolveDashboardFullscreen({ argv: ["--windowed", "--fullscreen"], setting: undefined, fleet: false }), true, "the last flag wins");
  assert.equal(resolveDashboardFullscreen({ argv: [], setting: "no", fleet: true }), true, "a setting that is not true or false is no setting");
});

test("on Windows, Chrome is preferred, and Edge, which every Windows has, is found when it is not there", () => {
  const env = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" };
  const chrome = "C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  assert.deepEqual(findKioskBrowser({ platform: "win32", env, exists: existing(edge, chrome) }), {
    name: "Google Chrome", path: chrome, family: "chromium",
  });
  assert.deepEqual(findKioskBrowser({ platform: "win32", env, exists: existing(edge) }), {
    name: "Microsoft Edge", path: edge, family: "chromium",
  });
  assert.equal(findKioskBrowser({ platform: "win32", env, exists: existing() }), null);
});

test("on macOS, browsers are found in /Applications and in the user's own", () => {
  const firefox = "/Applications/Firefox.app/Contents/MacOS/firefox";
  const brave = "/Users/a/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
  assert.deepEqual(findKioskBrowser({ platform: "darwin", env: {}, osHome: "/Users/a", exists: existing(firefox, brave) }), {
    name: "Brave", path: brave, family: "chromium",
  });
  assert.deepEqual(findKioskBrowser({ platform: "darwin", env: {}, osHome: "/Users/a", exists: existing(firefox) }), {
    name: "Firefox", path: firefox, family: "firefox",
  });
});

test("on Linux, browsers are found on the PATH, and a snap is known for one", () => {
  const env = { PATH: "/usr/local/bin:/usr/bin:/snap/bin" };
  assert.deepEqual(findKioskBrowser({ platform: "linux", env, exists: existing("/usr/bin/google-chrome-stable", "/usr/bin/firefox") }), {
    name: "Google Chrome", path: "/usr/bin/google-chrome-stable", family: "chromium",
  });
  // Ubuntu: /usr/bin/firefox only runs the snap.
  assert.deepEqual(findKioskBrowser({ platform: "linux", env, exists: existing("/usr/bin/firefox", "/snap/bin/firefox") }), {
    name: "Firefox", path: "/usr/bin/firefox", family: "firefox", snap: "firefox",
  });
  assert.equal(findKioskBrowser({ platform: "linux", env, exists: existing("/usr/bin/xdg-open") }), null);
});

test("the browser runs on its own profile: in Shipyard's home, or where a snap may write", () => {
  const chrome: KioskBrowser = { name: "Google Chrome", path: "/usr/bin/google-chrome", family: "chromium" };
  assert.equal(kioskProfileDir(chrome, "/home/a/.shipyard", "/home/a"), join("/home/a/.shipyard", "dashboard-browser"));
  assert.equal(
    kioskProfileDir({ ...chrome, name: "Chromium", snap: "chromium" }, "/home/a/.shipyard", "/home/a"),
    "/home/a/snap/chromium/common/shipyard-dashboard",
  );
});

test("a Chromium browser and Firefox are each started in kiosk mode, on their own profile, at the dashboard", () => {
  const url = "http://localhost:3000";
  const chromium = kioskArgs({ name: "Microsoft Edge", path: "msedge", family: "chromium" }, url, "/p");
  assert.ok(chromium.includes("--kiosk"), "kiosk: fullscreen with no window chrome");
  assert.ok(chromium.includes("--user-data-dir=/p"), "its own profile, so an open browser does not swallow the flags");
  assert.equal(chromium.at(-1), url);
  assert.deepEqual(kioskArgs({ name: "Firefox", path: "firefox", family: "firefox" }, url, "/p"), [
    "--kiosk", "--new-instance", "--profile", "/p", url,
  ]);
});

test("fullscreen starts the browser found in kiosk mode, and opens no ordinary window", async () => {
  const launched: Array<{ command: string; args: string[] }> = [];
  const made: string[] = [];
  const opened: string[] = [];
  const lines: string[] = [];
  const result = await openDashboard({
    url: "http://localhost:3000",
    fullscreen: true,
    home: "/h",
    find: () => ({ name: "Google Chrome", path: "/usr/bin/google-chrome", family: "chromium" }),
    launch: async (command, args) => void launched.push({ command, args }),
    openWindow: async (url) => void opened.push(url),
    mkdir: (dir) => void made.push(dir),
    log: (line) => void lines.push(line),
  });
  assert.deepEqual(result, { mode: "kiosk", browser: "Google Chrome" });
  assert.equal(launched.length, 1);
  assert.equal(launched[0]!.command, "/usr/bin/google-chrome");
  assert.ok(launched[0]!.args.includes("--kiosk"));
  assert.deepEqual(made, [join("/h", "dashboard-browser")], "the profile directory is made before the browser needs it");
  assert.deepEqual(opened, []);
  assert.ok(lines.some((line) => line.includes("fullscreen in Google Chrome")), lines.join("\n"));
});

test("with no browser that has a kiosk mode, or one that will not start, the default browser opens, and the log says why", async () => {
  for (const scenario of ["none", "fails"] as const) {
    const opened: string[] = [];
    const lines: string[] = [];
    const result = await openDashboard({
      url: "http://localhost:3000",
      fullscreen: true,
      home: "/h",
      find: () => (scenario === "none" ? null : { name: "Firefox", path: "/nope/firefox", family: "firefox" }),
      launch: async () => {
        throw new Error("spawn /nope/firefox ENOENT");
      },
      openWindow: async (url) => void opened.push(url),
      mkdir: () => undefined,
      log: (line) => void lines.push(line),
    });
    assert.deepEqual(result, { mode: "window" }, scenario);
    assert.deepEqual(opened, ["http://localhost:3000"], scenario);
    const why = scenario === "none" ? "No browser with a kiosk mode" : "Could not start Firefox fullscreen (spawn /nope/firefox ENOENT)";
    assert.ok(lines.some((line) => line.includes(why)), lines.join("\n"));
  }
});

test("windowed opens the default browser, and looks for no other", async () => {
  const opened: string[] = [];
  const result = await openDashboard({
    url: "http://localhost:3000",
    fullscreen: false,
    home: "/h",
    find: () => assert.fail("not looked for"),
    launch: async () => assert.fail("not started"),
    openWindow: async (url) => void opened.push(url),
    log: () => undefined,
  });
  assert.deepEqual(result, { mode: "window" });
  assert.deepEqual(opened, ["http://localhost:3000"]);
});
