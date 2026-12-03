import '../styles/global.css';
import '../styles/inbox.css';
import '../styles/drawer.css';
import './console.css';
import { Api, errorLine } from './api.js';
import { browserEnv, createAuth, type Auth } from './auth.js';
import { loadConfig } from './config.js';
import { FleetStore } from './fleet-store.js';
import { GITHUB_RETURN_KEY, sortReturn, type GitHubReturn } from './returns.js';
import './shipyard-app.js';
import type { ShipyardApp } from './shipyard-app.js';

/**
 * The console's entry: read config.json, settle who is signed in, and mount
 * the console with a store that is already reading the fleet.
 *
 * GitHub sends the operator's browser back here twice while Shipyard is being
 * connected to it: once with the code the new app is redeemed with
 * (`?code=…&state=…`), and once when the app has been installed
 * (`?installation_id=…&setup_action=…`). Either can arrive in a tab that has
 * to sign in first, so what GitHub said is taken out of the address and kept
 * for this tab until someone is signed in to act on it.
 *
 * Outright Mental ID sends the browser back with `?code=…&state=…` too, on a
 * path of its own. Which of the two a load is the answer to is settled first,
 * by the path alone (returns.ts).
 */

/** Act on what GitHub sent the browser back with. Returns what to tell the operator if it went wrong. */
async function finishGitHubReturn(api: Api, returned: GitHubReturn): Promise<string | null> {
  try {
    if (returned.code) await api.post('/github/app', { code: returned.code, state: returned.state });
    // Either way the app may be installed by now: look.
    await api.post('/github/refresh').catch(() => undefined);
    return null;
  } catch (error) {
    return `GitHub was not connected: ${errorLine(error)}`;
  }
}

function say(root: HTMLElement, text: string, again?: { label: string; action: () => void }): void {
  const line = document.createElement('div');
  line.className = 'console-starting';
  line.setAttribute('role', 'status');
  line.textContent = text;
  if (again) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'console-button is-primary';
    button.textContent = again.label;
    button.addEventListener('click', again.action);
    line.append(button);
  }
  root.replaceChildren(line);
}

async function boot(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  say(root, 'Shipyard');

  // The provider's answer first: on its own path, the query is the sign-in's and GitHub's stash never sees it.
  const { callback, github: returned } = sortReturn(location.pathname, location.search, sessionStorage);
  if (callback === null && location.search) history.replaceState(null, '', `${location.pathname}${location.hash}`);

  const config = await loadConfig();
  let auth: Auth | null = null;
  const failed = (error: string): void => {
    say(root, `Sign-in failed: ${error}`, { label: 'Sign in again', action: () => { void auth?.signIn(); } });
  };
  // A console already drawn that finds it cannot stay signed in says so in place of itself.
  auth = createAuth(config.oidc, browserEnv(failed));
  const outcome = await auth.start(callback);
  if ('redirected' in outcome) return; // leaving for Outright Mental ID
  if ('signedOut' in outcome) {
    say(root, 'You are signed out of Shipyard.', { label: 'Sign in', action: () => { void auth?.signIn(); } });
    return;
  }
  if (!outcome.ok) {
    failed(outcome.error);
    return;
  }

  const api = new Api(config.apiBase, auth);
  let notice: string | null = null;
  if (returned) {
    try { sessionStorage.removeItem(GITHUB_RETURN_KEY); } catch { /* no storage */ }
    say(root, 'Connecting to GitHub…');
    notice = await finishGitHubReturn(api, returned);
    // Where the connection is finished: the app installed, repositories subscribed to.
    location.hash = '#/repositories';
  }

  const store = new FleetStore(api, auth, config.wsUrl);
  store.start();

  const app = document.createElement('shipyard-app') as ShipyardApp;
  app.store = store;
  app.api = api;
  app.auth = auth;
  app.notice = notice;
  root.replaceChildren(app);
}

boot().catch((error: unknown) => {
  const root = document.getElementById('app');
  if (root) say(root, `The console could not start: ${error instanceof Error ? error.message : String(error)}`);
});
