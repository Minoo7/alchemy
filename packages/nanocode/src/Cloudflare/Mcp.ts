import type { Contracts } from "nanocode-ts";
import type { App } from "nanocode-ts/cloudflare";
import type { AgentSession } from "./SessionObjects.ts";

type McpEnv = Record<`MCP_${number}`, App.PrivateBinding> & { MCP_RESOLVER?: App.PrivateBinding };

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

/**
 * MCP binding adapter for a custom Nanocode Split. Each name corresponds to
 * MCP_0, MCP_1 and so on. The optional MCP_RESOLVER binding discovers and
 * authenticates additional servers for each account and session.
 */
export function mcpServers(names: string[]) {
  const servers = names.map((name, i) => ({ name, url: `https://mcp-${i}.internal/mcp` }));
  const origins = new Set(servers.map((server) => new URL(server.url).origin));
  return {
    servers: (authority: App.SessionAuthority, env: McpEnv) => {
      const own = servers.map((server) => ({
        ...server,
        headers: { "x-nanocode-account": encodeURIComponent(authority.account_id) },
      }));
      return env.MCP_RESOLVER ? resolveServers(env.MCP_RESOLVER, authority, own, origins) : own;
    },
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
