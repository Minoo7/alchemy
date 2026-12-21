import * as CF from "@alchemy.run/cloudflare";
import { liveEndpoint, s3CredentialsPolicy } from "@alchemy.run/cloudflare/R2/S3CredentialsBinding";
import * as Daytona from "@alchemy.run/daytona";
import * as Output from "alchemy/Output";
import { sha256 } from "alchemy/Util/sha256";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { PythonCommand } from "./PythonCommand.ts";

/**
 * Mount a Cloudflare workspace bucket in Daytona v2. The token grants access
 * to this bucket alone. Only the R2 endpoint can receive its credentials.
 * The prefix determines the logical IDs of the token, secrets and volume.
 */
export const bucketVolume = Effect.fn(function* (prefix: string, bucket: CF.R2.Bucket) {
  const token = yield* CF.ApiToken.AccountApiToken(prefix + "VolumeKey", {
    policies: [
      Output.all(bucket.accountId, bucket.bucketName, bucket.jurisdiction).pipe(
        Output.map(([account, name, jurisdiction]) =>
          s3CredentialsPolicy(account, name, jurisdiction, "read-write"),
        ),
      ),
    ],
  });
  const endpoint = Output.all(bucket.accountId, bucket.jurisdiction).pipe(
    Output.map(([account, jurisdiction]) => liveEndpoint(account, jurisdiction)),
  );
  const allowedDomains = [endpoint.pipe(Output.map((url) => new URL(url).hostname))];
  const access = yield* Daytona.Secret(prefix + "Access", {
    value: token.tokenId.pipe(Output.map((id) => Redacted.make(id))),
    allowedDomains,
  });
  const secret = yield* Daytona.Secret(prefix + "Secret", {
    value: token.value.pipe(
      Output.mapEffect((value) =>
        sha256(Redacted.value(value)).pipe(Effect.map((digest) => Redacted.make(digest))),
      ),
    ),
    allowedDomains,
  });
  return yield* Daytona.Volume(prefix + "Files", {
    type: "bucket",
    bucket: {
      name: bucket.bucketName,
      endpoint,
      pathStyle: true,
      region: "auto",
      credentials: { accessKeySecret: access.name, secretKeySecret: secret.name },
    },
  });
});

export interface ExecutionOptions {
  /** Daytona v2 image with Python and any native tools the agent may use. */
  readonly image: Daytona.Image;
  /** Bucket volume shared with the Nanocode workspace. */
  readonly volume: Daytona.Volume;
  /** Sandbox name prefix. */
  readonly prefix?: string;
  /** Reserved CPU cores per invocation. Defaults to one. */
  readonly cpu?: number;
  /** Reserved memory per invocation in MiB. Defaults to 4096. */
  readonly memoryMib?: number;
}

/**
 * Handler for a private workspace runner Worker. Each Python or PDF call owns
 * a scoped Daytona sandbox. A two-minute lifetime bounds cleanup if the host
 * disappears during the default 90-second command window.
 */
export const execution = (options: ExecutionOptions) =>
  Effect.gen(function* () {
    const boxes = yield* Daytona.CreateSandbox(options.image, { prefix: options.prefix });
    const mount = yield* Daytona.MountVolume(options.volume, { path: "/workspace" });
    return {
      fetch: PythonCommand((session, network) =>
        Effect.acquireRelease(
          boxes.create({
            mounts: [{ ...mount, subpath: session + "/" }],
            cpu: options.cpu ?? 1,
            memoryMib: options.memoryMib ?? 4096,
            networkPolicy: { blockAll: !network },
            lifecyclePolicy: { timeout: "2 minutes", onTimeout: "delete" },
          }),
          (job) => boxes.delete(job.sandboxId).pipe(Effect.orDie),
        ),
      ),
    };
  }).pipe(Effect.provide(Layer.mergeAll(Daytona.CreateSandboxHttp, Daytona.MountVolumeLive)));
