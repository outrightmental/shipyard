import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import { join, posix, win32 } from "node:path";
import open from "open";

/**
 * How the dashboard is shown in a browser (#75).
 *
 * A fleet member's screen shows its dashboard and nothing else: the browser
 * opens in kiosk mode — fullscreen, with no address bar, tabs or title bar.
 * Anywhere else the dashboard opens in an ordinary window, as it always has.
 * Either can be asked for: `dashboard_fullscreen` in env.yaml (a fleet
 * member's own, too), or `--fullscreen` / `--windowed` on the command line,
 * which win over the file.
 *
 * Kiosk mode is a launch flag of the browser itself, not something a page can
 * ask for, so the browser is found and started here rather than through the
 * system's "open this address" (which offers no say in how). Looked for, in
 * order: Google Chrome, Microsoft Edge, Chromium, Brave, then Firefox. Every
 * one of them has a kiosk mode on Windows, macOS and Linux. A machine with
 * none of them gets its default browser in an ordinary window, and the log
 * says why.
 *
 * The browser runs on a profile of its own, kept under Shipyard's home. A
 * Chromium browser already running on the user's profile hands any address
 * it is given to that window and drops every other flag, kiosk included; on
 * its own profile it is a separate instance that honours them. That profile
 * also keeps the dashboard's window clear of the user's tabs, extensions and
 * "restore pages?" prompts.
 *
 * To leave it: Alt+F4 on Windows and Linux, ⌘Q on macOS, closes the window.
 * A member opens it again only when it next starts with no dashboard page
 * open on the machine.
 */

/** A browser that has a kiosk mode, and how it is started. */
export interface KioskBrowser {
  name: string;
  /** The executable. */
  path: string;
  family: "chromium" | "firefox";
  /** Linux: installed as a snap, which may write only under ~/snap/<snap>. */
  snap?: string;
}

interface Candidate {
  name: string;
  family: KioskBrowser["family"];
  /** Windows: the executable, under Program Files or the user's local app data. */
  windows?: string;
  /** macOS: the executable, under /Applications or ~/Applications. */
  mac?: string;
  /** Linux: the commands it is run by, looked for on the PATH. */
  linux?: string[];
  /** Linux: the snap it comes as, when it does. */
  snap?: string;
}

/** Most kiosk-worthy first. Firefox last: its kiosk mode came later, and it shows a first-run page on a new profile. */
const CANDIDATES: readonly Candidate[] = [
  {
    name: "Google Chrome",
    family: "chromium",
    windows: "Google\\Chrome\\Application\\chrome.exe",
    mac: "Google Chrome.app/Contents/MacOS/Google Chrome",
    linux: ["google-chrome", "google-chrome-stable"],
  },
  {
    name: "Microsoft Edge",
    family: "chromium",
    windows: "Microsoft\\Edge\\Application\\msedge.exe",
    mac: "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    linux: ["microsoft-edge", "microsoft-edge-stable"],
  },
  {
    name: "Chromium",
    family: "chromium",
    windows: "Chromium\\Application\\chrome.exe",
    mac: "Chromium.app/Contents/MacOS/Chromium",
    linux: ["chromium", "chromium-browser"],
    snap: "chromium",
  },
  {
    name: "Brave",
    family: "chromium",
    windows: "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    mac: "Brave Browser.app/Contents/MacOS/Brave Browser",
    linux: ["brave-browser", "brave"],
    snap: "brave",
  },
  {
    name: "Firefox",
    family: "firefox",
    windows: "Mozilla Firefox\\firefox.exe",
    mac: "Firefox.app/Contents/MacOS/firefox",
    linux: ["firefox"],
    snap: "firefox",
  },
];

export interface FindBrowserOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  osHome?: string;
  /** For tests: whether a file is there. */
  exists?: (file: string) => boolean;
}

/** The browser to show the dashboard in kiosk mode with, or null when this machine has none that can. */
export function findKioskBrowser(options: FindBrowserOptions = {}): KioskBrowser | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const osHome = options.osHome ?? os.homedir();
  const exists = options.exists ?? existsSync;

  for (const candidate of CANDIDATES) {
    if (platform === "win32" && candidate.windows) {
      const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(
        (root): root is string => typeof root === "string" && root !== "",
      );
      for (const root of roots) {
        const file = win32.join(root, candidate.windows);
        if (exists(file)) return { name: candidate.name, path: file, family: candidate.family };
      }
    } else if (platform === "darwin" && candidate.mac) {
      for (const root of ["/Applications", posix.join(osHome, "Applications")]) {
        const file = posix.join(root, candidate.mac);
        if (exists(file)) return { name: candidate.name, path: file, family: candidate.family };
      }
    } else if (platform !== "win32" && platform !== "darwin" && candidate.linux) {
      const dirs = (env.PATH ?? "").split(":").filter((dir) => dir !== "");
      for (const command of candidate.linux) {
        for (const dir of dirs) {
          const file = posix.join(dir, command);
          if (!exists(file)) continue;
          // Ubuntu's /usr/bin/firefox and /usr/bin/chromium-browser only run the snap.
          const snap = candidate.snap !== undefined && exists(posix.join("/snap/bin", candidate.snap)) ? candidate.snap : undefined;
          return { name: candidate.name, path: file, family: candidate.family, ...(snap ? { snap } : {}) };
        }
      }
    }
  }
  return null;
}

/**
 * Where the dashboard's browser keeps its profile. A snap may write only
 * under its own directory in the user's home, so a snap's is there.
 */
export function kioskProfileDir(browser: KioskBrowser, home: string, osHome: string = os.homedir()): string {
  if (browser.snap) return posix.join(osHome, "snap", browser.snap, "common", "shipyard-dashboard");
  return join(home, "dashboard-browser");
}

/** What the browser is started with to show `url` fullscreen, with no window chrome, on its own profile. */
export function kioskArgs(browser: KioskBrowser, url: string, profileDir: string): string[] {
  if (browser.family === "firefox") {
    return ["--kiosk", "--new-instance", "--profile", profileDir, url];
  }
  return [
    "--kiosk",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    // The window is closed by a key press, or by the machine going down:
    // neither is a crash to offer to restore from.
    "--disable-session-crashed-bubble",
    "--noerrdialogs",
    url,
  ];
}

/** What started browsers are, for tests. */
export type Launch = (command: string, args: string[]) => Promise<void>;

/** Starts a browser that outlives this process: a member restarts on every update, and its dashboard window stays. */
const launchDetached: Launch = (command, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });

export interface OpenDashboardOptions {
  url: string;
  /** Kiosk mode: fullscreen, no window chrome. */
  fullscreen: boolean;
  /** Shipyard's home, where the browser's own profile is kept. */
  home: string;
  log?: (line: string) => void;
  /** For tests. */
  find?: () => KioskBrowser | null;
  launch?: Launch;
  openWindow?: (url: string) => Promise<unknown>;
  osHome?: string;
  mkdir?: (dir: string) => void;
}

export interface OpenDashboardResult {
  /** How it was shown: in kiosk mode in `browser`, or in an ordinary window of the default browser. */
  mode: "kiosk" | "window";
  browser?: string;
}

/** Shows the dashboard in a browser: in kiosk mode when `fullscreen`, and when this machine has a browser that can. */
export async function openDashboard(options: OpenDashboardOptions): Promise<OpenDashboardResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const openWindow = options.openWindow ?? ((url: string) => open(url));
  if (options.fullscreen) {
    const browser = (options.find ?? findKioskBrowser)();
    if (browser) {
      const profileDir = kioskProfileDir(browser, options.home, options.osHome);
      try {
        (options.mkdir ?? ((dir: string) => mkdirSync(dir, { recursive: true })))(profileDir);
        await (options.launch ?? launchDetached)(browser.path, kioskArgs(browser, options.url, profileDir));
        log(`[Dashboard] Opened ${options.url} fullscreen in ${browser.name} (${browser.path})`);
        return { mode: "kiosk", browser: browser.name };
      } catch (error) {
        log(
          `[Dashboard] Could not start ${browser.name} fullscreen (${error instanceof Error ? error.message : String(error)}): ` +
            "opening the default browser in a normal window instead",
        );
      }
    } else {
      log(
        "[Dashboard] No browser with a kiosk mode found (Chrome, Edge, Chromium, Brave or Firefox): " +
          "opening the default browser in a normal window instead",
      );
    }
  }
  log(`[Dashboard] Opening browser at ${options.url}`);
  await openWindow(options.url);
  return { mode: "window" };
}

/**
 * Whether the dashboard opens fullscreen: `--fullscreen` or `--windowed` if
 * given, else `dashboard_fullscreen` from env.yaml, else yes for a fleet
 * member and no for anything else.
 */
export function resolveDashboardFullscreen(options: {
  argv: readonly string[];
  setting: unknown;
  fleet: boolean;
}): boolean {
  const { argv, setting, fleet } = options;
  // The last of the two on the command line wins, as with most flags.
  const fullscreenAt = argv.lastIndexOf("--fullscreen");
  const windowedAt = argv.lastIndexOf("--windowed");
  if (fullscreenAt !== -1 || windowedAt !== -1) return fullscreenAt > windowedAt;
  if (typeof setting === "boolean") return setting;
  return fleet;
}
