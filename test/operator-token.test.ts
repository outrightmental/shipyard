import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { claimsForClient, createJwtVerifier, JWKS_REFETCH_FLOOR_MS, operatorFromClaims } from "../src/platform/jwt.js";

/**
 * The tokens a console presents: Outright Mental ID access tokens, verified
 * with real RSA keys made here. The audience is the whole of the access
 * check, so every way a token could be someone else's is tried.
 */

const ISSUER = "https://identity.test";
const AUDIENCE = "shipyard";
const NOW = Date.parse("2026-12-02T12:00:00Z");

const b64 = (value: unknown): string => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

function keyPair(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, publicKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } as never };
}

const KEY_1 = keyPair("key-1");
const KEY_2 = keyPair("key-2");

/** An access token as Outright Mental ID issues one for this client. */
const GOOD = {
  iss: ISSUER, sub: "om_01HZXOPERATOR", aud: AUDIENCE, client_id: AUDIENCE, scope: "openid profile email offline_access",
  jti: "t-1", iat: NOW / 1000 - 60, exp: NOW / 1000 + 840, sid: "s-1",
  email: "operator@example.com", email_verified: true, call_sign: "Roger", roles: ["admin"],
};

function sign(claims: Record<string, unknown>, options: { kid?: string; key?: KeyObject; header?: Record<string, unknown> } = {}): string {
  const header = b64({ alg: "RS256", typ: "at+jwt", kid: options.kid ?? KEY_1.kid, ...(options.header ?? {}) });
  const payload = b64(claims);
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(options.key ?? KEY_1.privateKey).toString("base64url")}`;
}

const refused = async (verifying: Promise<unknown>, code: string, status = 401): Promise<void> => {
  await assert.rejects(verifying, (error: { code?: string; status?: number }) => error.code === code && error.status === status, code);
};

/** A verifier with its key set in hand, and a clock that stands still. */
const verifier = () => createJwtVerifier({ issuer: ISSUER, audience: AUDIENCE, jwks: { keys: [KEY_1.jwk] }, now: () => NOW });

test("an access token Outright Mental ID signed for Shipyard names the operator: id, address and call sign", async () => {
  const verify = verifier();
  assert.deepEqual(await verify(sign(GOOD)), { sub: "om_01HZXOPERATOR", email: "operator@example.com", callSign: "Roger" });
  // The type is the access token's, in any case and in its long form.
  assert.equal((await verify(sign(GOOD, { header: { typ: "AT+JWT" } }))).sub, GOOD.sub);
  assert.equal((await verify(sign(GOOD, { header: { typ: "application/at+jwt" } }))).sub, GOOD.sub);
  // An account that has chosen no call sign, and a token that carries no address.
  assert.deepEqual(await verify(sign({ ...GOOD, call_sign: undefined, email: undefined })), { sub: GOOD.sub, email: null, callSign: null });
});

test("a token is for Shipyard when its audience is this client, alone or among others, and never otherwise", async () => {
  const verify = verifier();
  assert.equal((await verify(sign({ ...GOOD, aud: ["operations", AUDIENCE] }))).sub, GOOD.sub);
  // A token another of the studio's products was issued: the same issuer, the same key, the same person.
  await refused(verify(sign({ ...GOOD, aud: "operations", client_id: "operations" })), "JWT_AUDIENCE");
  await refused(verify(sign({ ...GOOD, aud: ["operations", "apes"] })), "JWT_AUDIENCE");
  await refused(verify(sign({ ...GOOD, aud: undefined })), "JWT_AUDIENCE");
  // The client id alone is not the audience.
  await refused(verify(sign({ ...GOOD, aud: undefined, client_id: AUDIENCE })), "JWT_AUDIENCE");
  await refused(verify(sign({ ...GOOD, aud: "shipyard " })), "JWT_AUDIENCE");
});

test("a token from another issuer is refused, however alike the issuer looks", async () => {
  const verify = verifier();
  await refused(verify(sign({ ...GOOD, iss: "https://example.com" })), "JWT_ISSUER");
  await refused(verify(sign({ ...GOOD, iss: `${ISSUER}/` })), "JWT_ISSUER");
  await refused(verify(sign({ ...GOOD, iss: "https://staging.identity.test" })), "JWT_ISSUER");
  await refused(verify(sign({ ...GOOD, iss: undefined })), "JWT_ISSUER");
});

test("a token is taken only between not-before and expiry, give or take a minute of clock", async () => {
  const verify = verifier();
  await refused(verify(sign({ ...GOOD, exp: NOW / 1000 - 600 })), "JWT_EXPIRED");
  await refused(verify(sign({ ...GOOD, exp: undefined })), "JWT_EXPIRED");
  await refused(verify(sign({ ...GOOD, exp: "tomorrow" })), "JWT_EXPIRED");
  // Thirty seconds past expiry is a clock's difference; two minutes is not.
  assert.equal((await verify(sign({ ...GOOD, exp: NOW / 1000 - 30 }))).sub, GOOD.sub);
  await refused(verify(sign({ ...GOOD, exp: NOW / 1000 - 120 })), "JWT_EXPIRED");
  assert.equal((await verify(sign({ ...GOOD, nbf: NOW / 1000 + 30 }))).sub, GOOD.sub);
  await refused(verify(sign({ ...GOOD, nbf: NOW / 1000 + 600 })), "JWT_NOT_YET");
});

test("a token with no signature, or one made with the public key as a shared secret, is refused before any key is looked at", async () => {
  let reads = 0;
  const verify = createJwtVerifier({
    issuer: ISSUER, audience: AUDIENCE, now: () => NOW,
    fetchImpl: (async () => { reads++; return Response.json({ keys: [KEY_1.jwk] }); }) as typeof fetch,
  });
  // alg "none": the claims of a good token, and nothing signing them.
  for (const alg of ["none", "None", "NONE"]) {
    await refused(verify(`${b64({ alg, typ: "at+jwt", kid: KEY_1.kid })}.${b64(GOOD)}.`), "JWT_ALGORITHM");
  }
  // HS256 confusion: an HMAC keyed with the issuer's public key, which anyone can read.
  for (const secret of [KEY_1.publicKey.export({ type: "spki", format: "pem" }), KEY_1.publicKey.export({ type: "pkcs1", format: "pem" })]) {
    for (const alg of ["HS256", "HS384", "HS512"]) {
      const signed = `${b64({ alg, typ: "at+jwt", kid: KEY_1.kid })}.${b64(GOOD)}`;
      const mac = createHmac(`sha${alg.slice(2)}`, secret).update(signed).digest("base64url");
      await refused(verify(`${signed}.${mac}`), "JWT_ALGORITHM");
    }
  }
  await refused(verify(sign(GOOD, { header: { alg: "PS256" } })), "JWT_ALGORITHM");
  await refused(verify(sign(GOOD, { header: { alg: undefined } })), "JWT_ALGORITHM");
  assert.equal(reads, 0);
});

test("a token another key signed, or whose claims changed after signing, is refused", async () => {
  const verify = verifier();
  await refused(verify("not.a.token"), "JWT_MALFORMED");
  await refused(verify("nonsense"), "JWT_MALFORMED");
  await refused(verify(""), "JWT_MALFORMED");
  // Signed by a stranger's key, under the issuer's key id.
  await refused(verify(sign(GOOD, { key: KEY_2.privateKey })), "JWT_SIGNATURE");
  const [h, , s] = sign(GOOD).split(".") as [string, string, string];
  await refused(verify(`${h}.${b64({ ...GOOD, aud: AUDIENCE, sub: "om_someone_else" })}.${s}`), "JWT_SIGNATURE");
  await refused(verify(sign(GOOD, { kid: "key-9" })), "JWT_KEY");
  await refused(verify(sign(GOOD, { header: { kid: undefined } })), "JWT_KEY");
  await refused(verify(sign({ ...GOOD, sub: undefined })), "JWT_SUBJECT");
  await refused(verify(sign({ ...GOOD, sub: "" })), "JWT_SUBJECT");
  // Not an access token at all.
  await refused(verify(sign(GOOD, { header: { typ: "dpop+jwt" } })), "JWT_TYPE");
  await refused(verify(sign(GOOD, { header: { typ: undefined } })), "JWT_TYPE");
});

test("an ID token is not an access token: the same issuer, key, audience and person, and it opens nothing", async () => {
  const verify = verifier();
  /** An ID token as Outright Mental ID issues one for this client: typ "JWT", a nonce, no client_id, no scope. */
  const idToken = {
    iss: ISSUER, sub: GOOD.sub, aud: AUDIENCE, iat: GOOD.iat, exp: GOOD.exp, auth_time: GOOD.iat, amr: ["email"], nonce: "n-1", at_hash: "h", sid: "s-1",
    email: GOOD.email, email_verified: true, call_sign: "Roger", preferred_username: "Roger", name: "Roger", roles: ["admin"], experience: "shipyard",
  };
  await refused(verify(sign(idToken, { header: { typ: "JWT" } })), "JWT_TYPE");
  await refused(verify(sign(GOOD, { header: { typ: "JWT" } })), "JWT_TYPE");
  await refused(verify(sign(GOOD, { header: { typ: "jwt" } })), "JWT_TYPE");
  // Even under an access token's type, claims that name no client, or another, are not an access token for this one.
  await refused(verify(sign(idToken)), "JWT_CLIENT");
  await refused(verify(sign({ ...GOOD, client_id: "operations" })), "JWT_CLIENT");
  // What API Gateway's authorizer verified is held to the same: an ID token's claims name no operator.
  assert.equal(operatorFromClaims(idToken), null);
});

test("a token whose parts are JSON but not objects is malformed, never a thrown error of another kind", async () => {
  const verify = verifier();
  const good = sign(GOOD).split(".") as [string, string, string];
  for (const part of ["null", "7", "\"text\"", "[]", "true"]) {
    await refused(verify(`${b64(part)}.${good[1]}.${good[2]}`), "JWT_MALFORMED");
    await refused(verify(`${good[0]}.${b64(part)}.${good[2]}`), "JWT_MALFORMED");
    await refused(verify(`${b64(part)}.${b64(part)}.x`), "JWT_MALFORMED");
  }
});

test("one key in the set that will not load is left out, and the others still verify", async () => {
  const broken = [
    { kty: "RSA", kid: "bad-e", n: (KEY_1.jwk as { n: string }).n, e: 65537 },
    { kty: "RSA", kid: "bad-n" },
    null,
    "a key",
    { kty: "RSA", kid: 7, n: "x", e: "AQAB" },
  ];
  for (const jwks of [{ keys: [...broken, KEY_1.jwk] }, { keys: [KEY_1.jwk, ...broken] }] as never[]) {
    const verify = createJwtVerifier({ issuer: ISSUER, audience: AUDIENCE, jwks, now: () => NOW });
    assert.equal((await verify(sign(GOOD))).sub, GOOD.sub);
    await refused(verify(sign(GOOD, { kid: "bad-e" })), "JWT_KEY");
    await refused(verify(sign(GOOD, { kid: "bad-n" })), "JWT_KEY");
  }
  // The same when the set is read from the issuer, and when what it answers is no key set at all.
  const read = createJwtVerifier({
    issuer: ISSUER, audience: AUDIENCE, now: () => NOW,
    fetchImpl: (async () => Response.json({ keys: [...broken, KEY_1.jwk] })) as typeof fetch,
  });
  assert.equal((await read(sign(GOOD))).sub, GOOD.sub);
  for (const body of [null, [], { keys: "none" }, { keys: null }]) {
    const odd = createJwtVerifier({ issuer: ISSUER, audience: AUDIENCE, now: () => NOW, fetchImpl: (async () => Response.json(body)) as typeof fetch });
    await refused(odd(sign(GOOD)), "JWT_KEY");
  }
});

test("the key set is read once and kept, and read again for a key it lacks, but not more often than the floor", async () => {
  let nowMs = NOW;
  let published = [KEY_1.jwk];
  const reads: string[] = [];
  const verify = createJwtVerifier({
    issuer: `${ISSUER}`, audience: AUDIENCE, now: () => nowMs,
    fetchImpl: (async (url: string) => { reads.push(String(url)); return Response.json({ keys: published }); }) as typeof fetch,
  });
  const claims = () => ({ ...GOOD, iat: nowMs / 1000 - 60, exp: nowMs / 1000 + 840 });

  assert.equal((await verify(sign(claims()))).sub, GOOD.sub);
  assert.equal((await verify(sign(claims()))).sub, GOOD.sub);
  assert.deepEqual(reads, [`${ISSUER}/.well-known/jwks.json`]);

  // A key no one has published: one more read looks for it, and the next such token within the floor asks for none.
  nowMs += JWKS_REFETCH_FLOOR_MS;
  await refused(verify(sign(claims(), { kid: KEY_2.kid, key: KEY_2.privateKey })), "JWT_KEY");
  assert.equal(reads.length, 2);
  await refused(verify(sign(claims(), { kid: "key-3", key: KEY_2.privateKey })), "JWT_KEY");
  await refused(verify(sign(claims(), { kid: KEY_2.kid, key: KEY_2.privateKey })), "JWT_KEY");
  assert.equal(reads.length, 2);

  // The issuer rotates the key in. Inside the floor the new key is still unknown; past it, it is read and taken.
  published = [KEY_1.jwk, KEY_2.jwk];
  nowMs += JWKS_REFETCH_FLOOR_MS - 1;
  await refused(verify(sign(claims(), { kid: KEY_2.kid, key: KEY_2.privateKey })), "JWT_KEY");
  assert.equal(reads.length, 2);
  nowMs += 1;
  assert.equal((await verify(sign(claims(), { kid: KEY_2.kid, key: KEY_2.privateKey }))).sub, GOOD.sub);
  assert.equal(reads.length, 3);
  // The old key still serves, with no further read.
  assert.equal((await verify(sign(claims()))).sub, GOOD.sub);
  assert.equal(reads.length, 3);
});

test("an issuer whose keys cannot be read refuses no one for good: it is asked again once the floor has passed, and not before", async () => {
  let up = false;
  let reads = 0;
  let nowMs = NOW;
  const verify = createJwtVerifier({
    issuer: ISSUER, audience: AUDIENCE, now: () => nowMs,
    fetchImpl: (async () => {
      reads++;
      if (!up) return new Response("down", { status: 502 });
      return Response.json({ keys: [KEY_1.jwk] });
    }) as typeof fetch,
  });
  await refused(verify(sign(GOOD)), "JWKS_UNAVAILABLE", 503);
  assert.equal(reads, 1);
  // While the issuer is down, every token inside the floor is answered 503 without another read, whatever key it names.
  await refused(verify(sign(GOOD)), "JWKS_UNAVAILABLE", 503);
  await refused(verify(sign(GOOD, { kid: "key-9" })), "JWKS_UNAVAILABLE", 503);
  nowMs += JWKS_REFETCH_FLOOR_MS - 1;
  await refused(verify(sign(GOOD)), "JWKS_UNAVAILABLE", 503);
  assert.equal(reads, 1);
  // Past the floor it is asked once more, and no more than once per floor while it stays down.
  nowMs += 1;
  await refused(verify(sign(GOOD)), "JWKS_UNAVAILABLE", 503);
  await refused(verify(sign(GOOD)), "JWKS_UNAVAILABLE", 503);
  assert.equal(reads, 2);
  // Back up: the next read past the floor takes, and the token is good.
  up = true;
  await refused(verify(sign(GOOD)), "JWKS_UNAVAILABLE", 503);
  nowMs += JWKS_REFETCH_FLOOR_MS;
  assert.equal((await verify(sign(GOOD))).sub, GOOD.sub);
  assert.equal(reads, 3);

  // A key set in hand goes on serving when a later read for an unknown key fails.
  up = false;
  nowMs += JWKS_REFETCH_FLOOR_MS;
  await refused(verify(sign(GOOD, { kid: KEY_2.kid, key: KEY_2.privateKey })), "JWKS_UNAVAILABLE", 503);
  assert.equal(reads, 4);
  assert.equal((await verify(sign(GOOD))).sub, GOOD.sub);
  await refused(verify(sign(GOOD, { kid: KEY_2.kid, key: KEY_2.privateKey })), "JWT_KEY");
  assert.equal(reads, 4);

  const unreachable = createJwtVerifier({
    issuer: ISSUER, audience: AUDIENCE, now: () => NOW,
    fetchImpl: (async () => { throw new Error("getaddrinfo ENOTFOUND"); }) as typeof fetch,
  });
  await refused(unreachable(sign(GOOD)), "JWKS_UNAVAILABLE", 503);
});

test("what API Gateway's authorizer hands the function names the same operator", () => {
  // The authorizer flattens every claim to a string; the ones read here are strings already.
  assert.deepEqual(
    operatorFromClaims({ sub: "om_01HZXOPERATOR", client_id: "shipyard", email: "operator@example.com", call_sign: "Roger", roles: "[admin]", email_verified: "true" }),
    { sub: "om_01HZXOPERATOR", email: "operator@example.com", callSign: "Roger" },
  );
  assert.deepEqual(operatorFromClaims({ sub: "om_01HZXOPERATOR", client_id: "shipyard" }), { sub: "om_01HZXOPERATOR", email: null, callSign: null });
  assert.equal(operatorFromClaims({ email: "operator@example.com", client_id: "shipyard" }), null);
  // Claims with no client named are not an access token's.
  assert.equal(operatorFromClaims({ sub: "om_01HZXOPERATOR", email: "operator@example.com" }), null);
  assert.equal(operatorFromClaims(null), null);
});

test("the HTTP API takes only an access token issued to this client, as the socket does", () => {
  // API Gateway checks aud and ignores client_id when aud is present: another client's token with this audience passes it.
  const ours = { sub: "om_01HZXOPERATOR", aud: "shipyard", client_id: "shipyard" };
  assert.deepEqual(claimsForClient(ours, "shipyard"), ours);
  assert.equal(claimsForClient({ ...ours, client_id: "another-product" }, "shipyard"), null);
  assert.equal(claimsForClient({ sub: "om_01HZXOPERATOR", aud: "shipyard" }, "shipyard"), null);
  assert.equal(claimsForClient(null, "shipyard"), null);
});
