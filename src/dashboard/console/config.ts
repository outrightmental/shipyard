/**
 * The console's configuration.
 *
 * The static build reads `/config.json` from its own origin. Terraform writes
 * it beside the build at deploy time (infra/console.tf) from the hosts and the
 * identity provider, so it is never bundled and a build is never tied to a
 * deploy:
 *
 *   { "apiBase": "/api",
 *     "wsUrl": "wss://ws.shipyard.outright.io",
 *     "oidc": { "issuer": "https://id.outrightmental.com", "clientId": "shipyard",
 *               "redirectUri": "https://shipyard.outrightmental.com/auth/callback",
 *               "scope": "openid profile email offline_access" },
 *     "release": "<commit>" }
 *
 * `oidc` is Outright Mental ID, where every person signs in: its issuer, the
 * console's client id there, the one address it sends the browser back to,
 * and the scopes asked for (`offline_access` is what answers a refresh token).
 */
export interface OidcConfig {
  /** Exactly as the provider names itself in `iss`: no trailing slash is added or taken away. */
  issuer: string;
  clientId: string;
  /** Null to use this origin's /auth/callback. */
  redirectUri: string | null;
  scope: string;
}

/** What a sign-in asks for when config.json does not say. */
export const DEFAULT_SCOPE = 'openid profile email offline_access';

export interface ConsoleConfig {
  apiBase: string;
  wsUrl: string;
  oidc: OidcConfig;
  /** The commit this console was deployed with. */
  release: string | null;
}

const trimSlash = (value: unknown): string => String(value ?? '').replace(/\/+$/, '');

/** A config.json as the console keeps it, or a thrown error saying what it lacks. */
export function normalizeConfig(raw: unknown): ConsoleConfig {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const oidc = (typeof input['oidc'] === 'object' && input['oidc'] !== null ? input['oidc'] : {}) as Record<string, unknown>;
  if (typeof oidc['issuer'] !== 'string' || !oidc['issuer'] || typeof oidc['clientId'] !== 'string' || !oidc['clientId']) {
    throw new Error('config.json names no sign-in: the console was not deployed with one');
  }
  const wsUrl = trimSlash(input['wsUrl']);
  if (!wsUrl) throw new Error('config.json names no WebSocket URL');
  return {
    apiBase: trimSlash(input['apiBase'] ?? '/api') || '/api',
    wsUrl,
    oidc: {
      issuer: oidc['issuer'],
      clientId: oidc['clientId'],
      redirectUri: typeof oidc['redirectUri'] === 'string' && oidc['redirectUri'] ? oidc['redirectUri'] : null,
      scope: typeof oidc['scope'] === 'string' && oidc['scope'].trim() ? oidc['scope'].trim() : DEFAULT_SCOPE,
    },
    release: typeof input['release'] === 'string' ? input['release'] : null,
  };
}

export async function loadConfig(fetchImpl: typeof fetch = fetch): Promise<ConsoleConfig> {
  const res = await fetchImpl('/config.json', { cache: 'no-store', headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`config.json could not be read (${res.status})`);
  return normalizeConfig(await res.json());
}
