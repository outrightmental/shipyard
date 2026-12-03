import { createPublicKey, createVerify, type KeyObject } from "node:crypto";
import { PlatformError, type Operator } from "./platform.js";

/**
 * Outright Mental ID access tokens: who a console is.
 *
 * A person signs in at Outright Mental ID (the studio's one account), and the
 * console carries the access token it was issued for the "shipyard" client.
 * Whether that person may open Shipyard is decided there and nowhere else: a
 * valid token whose audience is this client is the proof.
 *
 * The HTTP API's JWT authorizer verifies the token before the function is
 * called and hands it the claims. The WebSocket API has no such authorizer, so
 * its `$connect` verifies the token here, with the issuer's key set (RS256),
 * against the issuer and this client's audience. Nothing from npm: node:crypto
 * reads a JWK and verifies the signature.
 */

interface Jwk {
  kty: string;
  kid?: string;
  [key: string]: unknown;
}

const fromBase64Url = (text: string): Buffer => Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function malformed(): never {
  throw new PlatformError(401, "JWT_MALFORMED", "not a token");
}

export function decodeJwt(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signature: Buffer;
  signed: string;
} {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) malformed();
  const [h, p, s] = parts as [string, string, string];
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(fromBase64Url(h).toString("utf8"));
    payload = JSON.parse(fromBase64Url(p).toString("utf8"));
  } catch {
    return malformed();
  }
  // JSON that is not an object (null, a number, a list) is no header and no claims: refused here, so nothing later reads a field of it.
  if (!isRecord(header) || !isRecord(payload)) malformed();
  return { header, payload, signature: fromBase64Url(s), signed: `${h}.${p}` };
}

function indexKeys(jwks: { keys?: Jwk[] } | null): Map<string, KeyObject> {
  const index = new Map<string, KeyObject>();
  const listed: unknown = isRecord(jwks) ? jwks.keys : null;
  for (const jwk of (Array.isArray(listed) ? listed : []) as Jwk[]) {
    if (!isRecord(jwk) || jwk.kty !== "RSA" || typeof jwk.kid !== "string" || !jwk.kid) continue;
    // A key that will not load is left out, and the rest of the set still serves: a token it signed is refused as an unknown key.
    try {
      index.set(jwk.kid, createPublicKey({ key: jwk as never, format: "jwk" }));
    } catch { /* not a usable RSA key */ }
  }
  return index;
}

/** The key set is read again, for a key it lacks or after a read that failed, but no more often than this. */
export const JWKS_REFETCH_FLOOR_MS = 60_000;

export interface JwtVerifierOptions {
  /** https://id.outrightmental.com: the token's `iss`, exactly, and where the key set is read. */
  issuer: string;
  /** This client's id at the issuer ("shipyard"): the `aud` of a token issued for it. */
  audience: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The key set, when known (tests); otherwise read from the issuer and kept. */
  jwks?: { keys: Jwk[] } | null;
  clockSkewMs?: number;
  /** The least time between two reads of the key set, whether the last one answered or failed. */
  refetchFloorMs?: number;
}

/** A string claim, or null. */
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/**
 * The operator a verified ACCESS token's claims name, or null when they name
 * no one. Outright Mental ID signs its ID tokens with the same key, issuer and
 * audience; only an access token carries `client_id`, so claims without it are
 * not an access token's and name no one here.
 */
function operatorOf(claims: Record<string, unknown> | undefined | null): Operator | null {
  const sub = text(claims?.["sub"]);
  if (!sub || !text(claims?.["client_id"])) return null;
  return { sub, email: text(claims?.["email"]), callSign: text(claims?.["call_sign"]) };
}

/** A verifier for one issuer and client: the operator a valid access token names, or a thrown 401. */
export function createJwtVerifier(options: JwtVerifierOptions): (token: string) => Promise<Operator> {
  const { issuer, audience } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const clockSkewMs = options.clockSkewMs ?? 60_000;
  const refetchFloorMs = options.refetchFloorMs ?? JWKS_REFETCH_FLOOR_MS;
  let keys: Promise<Map<string, KeyObject>> | null = options.jwks ? Promise.resolve(indexKeys(options.jwks)) : null;
  /**
   * When the key set was last asked for. Neither a stream of unknown keys nor
   * an issuer that is down can make the function ask more often than the
   * floor: anyone can send a token, and each read holds an invocation open.
   */
  let askedAtMs = Number.NEGATIVE_INFINITY;
  /** Why the last read failed, while no key set is in hand. */
  let failure: PlatformError | null = null;

  function read(): Promise<Map<string, KeyObject>> {
    askedAtMs = now();
    /** The last set that was read, which goes on serving if this read fails. */
    const before = keys;
    const loading = fetchImpl(`${issuer.replace(/\/+$/, "")}/.well-known/jwks.json`, { signal: AbortSignal.timeout(10_000) })
      .then(async (res) => {
        if (!res.ok) throw new PlatformError(503, "JWKS_UNAVAILABLE", `the issuer's keys could not be read (${res.status})`);
        return indexKeys(await res.json() as { keys?: Jwk[] });
      }, (error: unknown) => {
        throw new PlatformError(503, "JWKS_UNAVAILABLE", `the issuer's keys could not be read (${error instanceof Error ? error.message : String(error)})`);
      });
    // A failed read is not kept. The set read before it serves again; with none, tokens are answered 503 until the floor has passed.
    loading.then(
      () => { failure = null; },
      (error: PlatformError) => {
        if (keys !== loading) return;
        keys = before;
        failure = before ? null : error;
      },
    );
    return loading;
  }

  async function keyFor(kid: string): Promise<KeyObject | null> {
    if (!keys) {
      // The issuer could not be read a moment ago: it is not asked again inside the floor.
      if (failure && now() - askedAtMs < refetchFloorMs) throw failure;
      keys = read();
    }
    const found = (await keys).get(kid);
    if (found) return found;
    // A key the issuer rotated in since the set was read: read it again, unless it was read a moment ago.
    if (options.jwks || now() - askedAtMs < refetchFloorMs) return null;
    keys = read();
    return (await keys).get(kid) ?? null;
  }

  return async function verify(token: string): Promise<Operator> {
    const { header, payload, signature, signed } = decodeJwt(token);
    // RS256 and nothing else: "none" and the shared-secret family (the public key offered as an HMAC secret) stop here.
    if (header["alg"] !== "RS256") throw new PlatformError(401, "JWT_ALGORITHM", "unsupported token algorithm");
    // An access token says so (RFC 9068, "at+jwt"), and nothing else is taken: the issuer's ID tokens are a plain
    // "JWT" under the same key, issuer and audience, and the type is what tells the two apart.
    const typ = header["typ"];
    if (typeof typ !== "string" || !["at+jwt", "application/at+jwt"].includes(typ.toLowerCase())) {
      throw new PlatformError(401, "JWT_TYPE", "not an access token");
    }
    const kid = typeof header["kid"] === "string" ? header["kid"] : "";
    const key = await keyFor(kid);
    if (!key) throw new PlatformError(401, "JWT_KEY", "unknown signing key");
    const verifier = createVerify("RSA-SHA256");
    verifier.update(signed);
    if (!verifier.verify(key, signature)) throw new PlatformError(401, "JWT_SIGNATURE", "bad token signature");

    const at = now();
    if (payload["iss"] !== issuer) throw new PlatformError(401, "JWT_ISSUER", "token from another issuer");
    // The audience is the whole of the access check: a token issued for another of the studio's products opens nothing here.
    const aud = payload["aud"];
    const audiences = Array.isArray(aud) ? aud : [aud];
    if (!audiences.includes(audience)) throw new PlatformError(401, "JWT_AUDIENCE", "token for another client");
    // An access token also names the client it was issued to; an ID token does not.
    if (payload["client_id"] !== audience) throw new PlatformError(401, "JWT_CLIENT", "not an access token for this client");
    const exp = payload["exp"];
    if (typeof exp !== "number" || exp * 1000 + clockSkewMs < at) throw new PlatformError(401, "JWT_EXPIRED", "token expired");
    const nbf = payload["nbf"];
    if (nbf !== undefined && (typeof nbf !== "number" || nbf * 1000 - clockSkewMs > at)) throw new PlatformError(401, "JWT_NOT_YET", "token not yet valid");
    const operator = operatorOf(payload);
    if (!operator) throw new PlatformError(401, "JWT_SUBJECT", "token names no one");
    return operator;
  };
}

/** Who the HTTP API's authorizer says a request is from, or null. */
export function operatorFromClaims(claims: Record<string, unknown> | undefined | null): Operator | null {
  return operatorOf(claims);
}

/**
 * The claims API Gateway's authorizer verified, kept only when they are an
 * access token issued to this client. The authorizer checks `aud` and looks at
 * `client_id` only when a token has no `aud`, so a token another client was
 * issued with this audience would pass it: refused here, as the socket's
 * `$connect` refuses it, so both doors take the same tokens.
 */
export function claimsForClient(claims: Record<string, unknown> | undefined | null, audience: string): Record<string, unknown> | null {
  return claims && claims["client_id"] === audience ? claims : null;
}
