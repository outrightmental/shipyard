import { isCallbackPath } from './auth.js';

/**
 * What the browser came back with, and whose it is.
 *
 * Two parties send the operator's browser back to the console with
 * `?code=…&state=…` in the address: Outright Mental ID, answering a sign-in,
 * and GitHub, handing over the code a new GitHub App is redeemed with. Given
 * to the wrong one, a sign-in code would be posted to the platform as a GitHub
 * code, or a GitHub code redeemed as a sign-in.
 *
 * They are told apart by the path and by nothing else. Outright Mental ID
 * answers on /auth/callback and only there (it matches the redirect address
 * exactly). GitHub returns to `/` (github-app.ts) and never there. So the path
 * is looked at first: on the callback path the query is the sign-in's and the
 * GitHub stash is only read back, never written; on every other path the
 * query is never a sign-in's.
 */

/** What GitHub sent the browser back with, kept for this tab until it is acted on. */
export const GITHUB_RETURN_KEY = 'shipyard.console.github-return';

export interface GitHubReturn {
  /** The manifest's code, with the state it was sent with. */
  code?: string;
  state?: string;
  /** The app was installed, or its installation changed. */
  installed?: boolean;
}

/** Take what GitHub said out of the address, and keep it. With nothing in the address, what was kept before. */
export function stashGitHubReturn(search: string, storage: Pick<Storage, 'getItem' | 'setItem'>): GitHubReturn | null {
  const query = new URLSearchParams(search);
  const code = query.get('code');
  const state = query.get('state');
  const found: GitHubReturn | null =
    code && state ? { code, state }
      : query.has('installation_id') || query.has('setup_action') || query.get('github') === 'installed' ? { installed: true }
        : null;
  if (found) {
    try { storage.setItem(GITHUB_RETURN_KEY, JSON.stringify(found)); } catch { /* no storage: acted on in this page load or not at all */ }
    return found;
  }
  try { return JSON.parse(storage.getItem(GITHUB_RETURN_KEY) ?? 'null') as GitHubReturn | null; } catch { return null; }
}

export interface SortedReturn {
  /** The query Outright Mental ID answered a sign-in with; null when this load is not its answer. */
  callback: string | null;
  /** What GitHub sent back, now or earlier in this tab (a sign-in may have come between). */
  github: GitHubReturn | null;
}

/** Whose the address is: the sign-in's on the callback path, GitHub's (if anyone's) anywhere else. */
export function sortReturn(pathname: string, search: string, storage: Pick<Storage, 'getItem' | 'setItem'>): SortedReturn {
  if (isCallbackPath(pathname)) return { callback: search, github: stashGitHubReturn('', storage) };
  return { callback: null, github: stashGitHubReturn(search, storage) };
}
