# Look up a shipment with Nanocode and Workers AI

The Worker asks a clerk in a Durable Object for the tracking code of order 42.
The model calls a typed lookup tool. Repeating the request reads the answer
from the same Nanocode session.

Use a Cloudflare profile with Workers AI and SQLite Durable Objects available.
From this directory, run `pnpm deploy`, then open the printed URL. The response
should include `DELTA-6732`. Run `pnpm destroy` to remove the deployment.
`pnpm test` deploys a test stack, checks the response and tears it down.

The endpoint is public and the order is fixed for the demo. Authenticate callers
and choose a separate session key per customer before using real order data.

### Python and PDF rendering on Daytona v2

The [Daytona example](daytona/resources.ts) defines a Python image with PyMuPDF,
Pillow and Poppler. `bucketVolume` grants Daytona access to the workspace bucket
through R2 credentials scoped to its endpoint. The [private Worker](daytona/Runner.ts)
calls `execution({ image, volume })`. Each command mounts only the session's
prefix at `/workspace` and releases its sandbox on completion. Files remain in
R2 for Bash, Read and subsequent Python calls.

Use the same bucket for the volume and the agent's R2 workspace. Pass the
Worker as the workspace runner and enable `pdf` to let Read request page ranges.
Install `@alchemy.run/daytona` for this integration and `@alchemy.run/docker`
when defining an inline Dockerfile. Existing SQLite workspaces need neither.
