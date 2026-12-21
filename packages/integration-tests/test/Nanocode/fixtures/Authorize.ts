/// <reference types="@cloudflare/workers-types" />
import type { App } from "@alchemy.run/nanocode/Cloudflare/SessionRunner";

export default {
  async fetch(request: Request) {
    if (new URL(request.url).pathname !== "/authorize") return new Response(null, { status: 404 });
    const { authority, request: op } = await request.json<App.ToolAuthorizationCall>();
    if (authority.account_id !== "owner" || authority.session_name !== "policy")
      return new Response(null, { status: 403 });
    if (op.kind === "read" && op.path === "/workspace/uploads/public.txt")
      return Response.json({ allow: true });
    return Response.json({ allow: false, reason: "Access denied by the workspace owner." });
  },
};
