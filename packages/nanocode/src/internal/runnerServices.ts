import { Contracts, Remote } from "nanocode-ts";
import type { App } from "nanocode-ts/cloudflare";
import type { AgentSession } from "../Cloudflare/SessionObjects.ts";
import { RecoveryError } from "../Errors.ts";
import { active, post } from "./authority.ts";
import { turnMetric } from "./telemetry.ts";

type Services = {
  TOKEN?: string;
  AUTH?: App.PrivateBinding;
  TOOLS?: App.PrivateBinding;
  TOOL_STATE?: string;
  TURN_EVENTS?: App.PrivateBinding;
};

export async function authenticate(request: Request, env: Services): Promise<App.Principal | null> {
  const token = Remote.bearerToken(request);
  if (!token) return null;
  if (!env.AUTH) return token === env.TOKEN ? { account: "owner" } : null;
  const response = await post(
    env.AUTH,
    "authenticate",
    {
      token,
      method: request.method,
      path: new URL(request.url).pathname,
    },
    request.signal,
  );
  if (response.status !== 200) return null;
  const principal: App.Principal = await response.json();
  if (
    typeof principal?.account !== "string" ||
    !principal.account.trim() ||
    principal.account.includes("\0")
  )
    return null;
  if (principal.read_only !== undefined && typeof principal.read_only !== "boolean") return null;
  const expires = principal.expires_at;
  if (expires != null && (!Number.isSafeInteger(expires) || expires <= Date.now())) return null;
  if (principal.read_only) {
    const path = new URL(request.url).pathname;
    if (
      request.method !== "GET" ||
      request.headers.has("upgrade") ||
      !/^\/sessions\/[^/]+\/(turns\/[^/]+|events|files(?:\/.*)?|metrics|subagents|alchemy|hands|blobs\/[^/]+)$/.test(
        path,
      )
    )
      return null;
  }
  if (!(await active(principal.account, principal.grant, env))) return null;
  return principal;
}

export async function hostTool(
  action: "call" | "recover",
  call: App.HostToolCall | Omit<App.HostToolCall, "input">,
  env: Services,
  signal: AbortSignal,
) {
  if (!env.TOOLS) throw new Error("Missing tools binding");
  const response = await post(
    env.TOOLS,
    action,
    env.TOOL_STATE ? { ...call, stateBinding: env.TOOL_STATE } : call,
    signal,
  );
  if (action === "recover" && response.status === 202) return Contracts.running;
  if (action === "recover" && response.status === 204) return undefined;
  if (action === "recover" && !response.ok)
    throw new RecoveryError({ message: "Receipt lookup failed", cause: response.status });
  if (response.status === 422) throw new Error(await response.text());
  if (!response.ok) throw new Error(`Tool Worker answered ${response.status}`);
  return response.json();
}

export async function onTurnComplete(event: App.TurnComplete, env: Services) {
  if (!env.TURN_EVENTS) return;
  const { account, session_id, request_id, status } = event;
  await post(env.TURN_EVENTS, "turn", {
    account,
    session_id,
    request_id,
    status,
    metric: turnMetric(event.report),
  }).catch(() => undefined);
}

type McpEnv = Record<`MCP_${number}`, App.PrivateBinding> & { MCP_RESOLVER?: App.PrivateBinding };

// Both fields enter the SDK's listing cache key as well as the private resolver request.
function resolverHeaders(authority: App.SessionAuthority) {
  if (!authority.session_name) throw new Error("MCP resolution requires a named session");
  return {
    "x-nanocode-account": encodeURIComponent(authority.account_id),
    "x-nanocode-session": encodeURIComponent(authority.session_name),
  };
}

async function resolveServers(
  resolver: App.PrivateBinding,
  authority: App.SessionAuthority,
  own: Contracts.McpServer[],
  origins: Set<string>,
): Promise<Contracts.McpServer[]> {
  const headers = resolverHeaders(authority);
  const response = await resolver.fetch(
    new Request("https://resolver/servers", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ session: authority.session_name }),
      redirect: "manual",
    }),
  );
  if (!response.ok) throw new Error(`MCP resolver answered ${response.status}`);
  const listed: unknown = ((await response.json()) as { servers?: unknown } | null)?.servers;
  if (!Array.isArray(listed)) throw new Error("MCP resolver returned no server list");
  const names = new Set(own.map((server) => server.name));
  const servers = [...own];
  for (const server of listed as { name?: unknown; url?: unknown }[]) {
    const url =
      typeof server?.url === "string" && URL.canParse(server.url) ? new URL(server.url) : undefined;
    // Include a revision in the path so changed settings get a fresh listing.
    if (
      typeof server?.name !== "string" ||
      !server.name ||
      url?.protocol !== "https:" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      throw new Error("MCP resolver returned an invalid server");
    if (names.has(server.name) || origins.has(url.origin)) continue;
    names.add(server.name);
    servers.push({ name: server.name, url: url.href, headers });
  }
  return servers;
}

export function mcpServers(names: string[]) {
  const servers = names.map((name, i) => ({ name, url: `https://mcp-${i}.internal/mcp` }));
  const origins = new Set(servers.map((server) => new URL(server.url).origin));
  return {
    // The SDK keys cached tool listings by server URL and headers, so this
    // header gives every account its own listing in memory and in the store.
    servers: (authority: App.SessionAuthority, env: McpEnv) => {
      const own = servers.map((server) => ({
        ...server,
        headers: { "x-nanocode-account": encodeURIComponent(authority.account_id) },
      }));
      return env.MCP_RESOLVER ? resolveServers(env.MCP_RESOLVER, authority, own, origins) : own;
    },
    // One Durable Object per listing key. Session objects are named by a JSON
    // array, so these names never address a session.
    store: (env: App.Env): Contracts.McpStore => {
      const object = (key: string) =>
        (env.SESSIONS as DurableObjectNamespace<AgentSession>).getByName(key);
      return {
        get: (key) => object(key).alchemyMcpGet(),
        put: (key, value, ttlMs) => object(key).alchemyMcpPut(value, ttlMs),
      };
    },
    fetch(authority: App.SessionAuthority, env: McpEnv) {
      const send = async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, { ...init, redirect: "manual" });
        const i = servers.findIndex((server) => server.url === request.url);
        const binding = env[`MCP_${i}`];
        if (i >= 0 && binding) {
          request.headers.set(
            "x-nanocode-authority",
            encodeURIComponent(JSON.stringify(authority)),
          );
          return binding.fetch(request);
        }
        const url = new URL(request.url);
        if (
          i >= 0 ||
          !env.MCP_RESOLVER ||
          !authority.session_name ||
          url.protocol !== "https:" ||
          origins.has(url.origin)
        )
          return new Response(null, { status: 403 });
        for (const name of [
          "authorization",
          "cookie",
          "proxy-authorization",
          "x-nanocode-authority",
        ])
          request.headers.delete(name);
        for (const [name, value] of Object.entries(resolverHeaders(authority)))
          request.headers.set(name, value);
        return env.MCP_RESOLVER.fetch(request);
      };
      return Object.assign(send, { preconnect() {} });
    },
  };
}
