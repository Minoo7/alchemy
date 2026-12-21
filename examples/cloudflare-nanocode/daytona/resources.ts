import * as CF from "@alchemy.run/cloudflare";
import * as Daytona from "@alchemy.run/daytona";
import * as Dockerfile from "@alchemy.run/docker/Dockerfile";
import { bucketVolume } from "@alchemy.run/nanocode/Cloudflare/Daytona";
import * as Effect from "effect/Effect";

export const resources = Effect.gen(function* () {
  const bucket = yield* CF.R2.Bucket("Workspace");
  const image = yield* Daytona.Image("Python", {
    dockerfile: Dockerfile.inline`
      FROM python:3.13-slim-bookworm
      RUN apt-get update && apt-get install -y --no-install-recommends nodejs curl ca-certificates poppler-utils && rm -rf /var/lib/apt/lists/*
      RUN pip install --no-cache-dir PyMuPDF==1.26.5 Pillow==11.3.0
    `,
  });
  const volume = yield* bucketVolume("", bucket);
  return { bucket, image, volume };
});
