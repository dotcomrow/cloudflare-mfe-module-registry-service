import { HttpError, isRecord } from "./util";

const issuer = "suncoast:graphql:operations";
const maxLifetimeSeconds = 60;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid token encoding.");
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
}

function decodeJson(value: string): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(value)));
}

export function operationVerificationKeys(value: string | undefined): Record<string, string> {
  if (!value) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  for (const [id, pem] of Object.entries(parsed)) {
    if (!/^v[1-9]\d{0,9}$/.test(id) || typeof pem !== "string" ||
        !/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(pem)) {
      return {};
    }
  }
  return parsed as Record<string, string>;
}

export async function verifyOperationAuthorization(
  authorization: string | null,
  keys: Record<string, string>,
  expected: {
    audience: string;
    operation: string;
    requestId: string;
    resource: Record<string, string>;
  },
): Promise<{ actor: string; expiration: number }> {
  try {
    if (!authorization || authorization.length > 4096 ||
        !authorization.startsWith("Bearer ") || !uuidV4.test(expected.requestId)) {
      throw new Error("Missing operation authorization.");
    }
    const parts = authorization.slice(7).split(".");
    if (parts.length !== 3) throw new Error("Invalid token format.");
    const [headerPart, claimsPart, signature] = parts;
    const header = decodeJson(headerPart);
    if (!isRecord(header) || header.alg !== "RS256" || header.typ !== "suncoast-operation+jwt" ||
        typeof header.kid !== "string" || !Object.hasOwn(keys, header.kid)) {
      throw new Error("Invalid token header.");
    }
    const pem = keys[header.kid];
    const der = Uint8Array.from(
      atob(pem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, "")),
      (char) => char.charCodeAt(0),
    );
    const key = await crypto.subtle.importKey(
      "spki", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
    );
    if (!await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, decodeBase64Url(signature), new TextEncoder().encode(`${headerPart}.${claimsPart}`),
    )) {
      throw new Error("Invalid token signature.");
    }
    const claims = decodeJson(claimsPart);
    const now = Math.floor(Date.now() / 1000);
    if (!isRecord(claims) || claims.iss !== issuer || claims.aud !== expected.audience ||
        claims.jti !== expected.requestId || claims.operation !== expected.operation ||
        typeof claims.sub !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._@-]{0,191}$/.test(claims.sub) ||
        typeof claims.iat !== "number" || typeof claims.exp !== "number" ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
        claims.iat > now + 5 || claims.exp <= now ||
        claims.exp <= claims.iat || claims.exp - claims.iat > maxLifetimeSeconds ||
        !isRecord(claims.resource)) {
      throw new Error("Invalid operation claims.");
    }
    const resource = claims.resource;
    if (Object.keys(resource).length !== Object.keys(expected.resource).length ||
        Object.entries(expected.resource).some(([field, value]) => resource[field] !== value)) {
      throw new Error("Operation resource does not match.");
    }
    return { actor: claims.sub, expiration: claims.exp };
  } catch {
    throw new HttpError(403, "A valid signed operation authorization is required.");
  }
}
