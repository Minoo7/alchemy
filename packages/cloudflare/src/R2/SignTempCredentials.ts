import { sha256 } from "alchemy/Util/sha256";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Redacted from "effect/Redacted";
import type { S3CredentialsValue } from "./S3Credentials.ts";
import {
  DEFAULT_TEMP_CREDENTIALS_TTL_SECONDS,
  InvalidTempCredentialsRequest,
  MAX_TEMP_CREDENTIALS_TTL_SECONDS,
  type TempCredentialsValue,
} from "./TempCredentials.ts";

export interface SignTempCredentialsRequest {
  /** Literal object key prefix. Include a trailing slash for directory boundaries. */
  readonly prefix: string;
  readonly permission: "object-read-only" | "object-read-write";
  /** Lifetime in seconds, from 1 to 604800. Defaults to one hour. */
  readonly ttlSeconds?: number;
}

const encoder = new TextEncoder();
const header = Base64Url.encode(JSON.stringify({ alg: "HS256", typ: "JWT" }));

/**
 * Sign temporary credentials for a single nonempty prefix with a live bucket's
 * S3 credentials. Unlike TempCredentialsHttp, this needs no account-wide policy
 * or API call. Only pass the derived credentials to the requesting client.
 * @see https://developers.cloudflare.com/r2/api/s3/temporary-credentials/
 */
export const signTempCredentials = Effect.fnUntraced(function* (
  parent: S3CredentialsValue,
  {
    prefix,
    permission,
    ttlSeconds = DEFAULT_TEMP_CREDENTIALS_TTL_SECONDS,
  }: SignTempCredentialsRequest,
): Effect.fn.Return<TempCredentialsValue, InvalidTempCredentialsRequest> {
  if (typeof prefix !== "string" || prefix.length === 0) {
    return yield* new InvalidTempCredentialsRequest({ message: "Expected a nonempty prefix." });
  }
  if (permission !== "object-read-only" && permission !== "object-read-write") {
    return yield* new InvalidTempCredentialsRequest({ message: "Expected an object permission." });
  }
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > MAX_TEMP_CREDENTIALS_TTL_SECONDS
  ) {
    return yield* new InvalidTempCredentialsRequest({ message: "Invalid R2 credential lifetime." });
  }
  const endpoint = /^https:\/\/([a-z0-9-]+)(?:\.([a-z]+))?\.r2\.cloudflarestorage\.com\/?$/.exec(
    parent.endpoint,
  );
  const jurisdiction = endpoint?.[2] ?? "default";
  if (
    !endpoint ||
    (jurisdiction !== "default" &&
      jurisdiction !== "eu" &&
      jurisdiction !== "us" &&
      jurisdiction !== "fedramp")
  ) {
    return yield* new InvalidTempCredentialsRequest({ message: "Expected a live R2 S3 endpoint." });
  }
  const iat = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const exp = iat + ttlSeconds;
  const claims = Base64Url.encode(
    JSON.stringify({
      bucket: parent.bucketName,
      scope: permission,
      paths: { prefixPaths: [prefix], objectPaths: [] },
      sub: endpoint[1],
      iss: parent.accessKeyId,
      aud: new URL(parent.endpoint).hostname,
      iat,
      exp,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const signature = yield* Effect.promise(async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(parent.secretAccessKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(unsigned)));
  });
  const jwt = `${unsigned}.${Base64Url.encode(signature)}`;
  return {
    endpoint: parent.endpoint,
    bucketName: parent.bucketName,
    jurisdiction,
    region: parent.region,
    accessKeyId: parent.accessKeyId,
    secretAccessKey: Redacted.make(yield* sha256(jwt)),
    sessionToken: Redacted.make(Base64.encode(`jwt/${jwt}`)),
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(exp * 1000)),
  };
});
