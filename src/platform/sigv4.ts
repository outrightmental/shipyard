import { createHash, createHmac } from "node:crypto";

/**
 * AWS Signature Version 4, for the one request the platform signs by hand:
 * the telling of Signal (signal.ts), made as the role the function runs as.
 * A few lines of node:crypto, so the function carries no signing package.
 */

/** What a request is signed as: a role's short-lived credentials, and the region it is signed for. */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Present when the credentials are a role's, as the function's are. */
  sessionToken?: string;
  region: string;
}

export interface SignedRequest {
  method: string;
  /** No query string: nothing here sends one, and one is refused, not signed wrongly. */
  url: string;
  body: string;
  /** The AWS service the request is for: `execute-api` for an API Gateway route. */
  service: string;
  /** Every header named here is signed, and sent. */
  headers?: Record<string, string>;
  credentials: AwsCredentials;
  /** Epoch millis: the time the request is signed at. */
  nowMs: number;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string): Buffer => createHmac("sha256", key).update(value).digest();

/** RFC 3986 encoding, as Signature Version 4 wants a path segment written. */
const encodeSegment = (segment: string): string =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * The headers to send with a request so that AWS takes it as signed:
 * `authorization`, `x-amz-date`, the session token where there is one, and
 * every header handed in. `host` is signed and not returned: `fetch` writes it
 * itself, from the URL.
 */
export function signedHeaders(request: SignedRequest): Record<string, string> {
  const { credentials, service } = request;
  const target = new URL(request.url);
  if (target.search !== "") throw new Error("a signed request here carries no query string");
  if (credentials.accessKeyId === "" || credentials.secretAccessKey === "" || credentials.region === "") {
    throw new Error("no credentials to sign with");
  }

  const stamp = new Date(request.nowMs).toISOString().replace(/[-:]|\.\d{3}/g, ""); // 20261203T031000Z
  const date = stamp.slice(0, 8);
  const all: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers ?? {})) all[name.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  all["host"] = target.host;
  all["x-amz-date"] = stamp;
  if (credentials.sessionToken) all["x-amz-security-token"] = credentials.sessionToken;

  const names = Object.keys(all).sort();
  const canonical = [
    request.method.toUpperCase(),
    // The path as it goes on the wire, each segment encoded once more: what every service but S3 signs.
    target.pathname.split("/").map(encodeSegment).join("/"),
    "",
    ...names.map((name) => `${name}:${all[name]}`),
    "",
    names.join(";"),
    sha256Hex(request.body),
  ].join("\n");

  const scope = `${date}/${credentials.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonical)].join("\n");
  const key = [date, credentials.region, service, "aws4_request"]
    .reduce<string | Buffer>((k, part) => hmac(k, part), `AWS4${credentials.secretAccessKey}`);
  const signature = createHmac("sha256", key).update(toSign).digest("hex");

  const { host: _host, ...sent } = all;
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}
