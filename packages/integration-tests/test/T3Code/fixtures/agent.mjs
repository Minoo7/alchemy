/**
 * A coding agent without a model, for T3 Code to run: it speaks ACP version 1
 * over stdio and answers with the last line of the person's message. T3 Code
 * wraps the first one of a chat in a tag, among instructions of its own. It also
 * asks for a title for the chat, which is the message again.
 *
 * - `[slow 5]` in that line spreads the answer over five seconds.
 * - `[ask]` asks for permission first, and says what it got.
 * - `[save-env /a/file]` writes its environment there.
 * - `[tools]` lists the tools and instructions of the MCP servers T3 Code named,
 *   except its own.
 * - `[tool name {"a": 1}]` calls one and says what it returned, `[slow 5]` in that
 *   line after five seconds.
 * - `[mcp prompts/get {"name": "x"}]` sends any request of MCP and says the result.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const MODEL = "echo";
const models = { currentModelId: MODEL, availableModels: [{ modelId: MODEL, name: "Echo" }] };

/** Turns in progress by session, to cancel. */
const running = new Map();
/** Permission requests waiting for T3 Code's answer. */
const asked = new Map();

/** The MCP servers T3 Code named for each session, started when first used. */
const servers = new Map();

const startServer = async ({ name, command, args, env }) => {
  const child = spawn(command, args, {
    env: { ...process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const write = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const waiting = [];
  const notices = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { id, method, result, error } = JSON.parse(line);
    if (method) notices.push(method);
    else waiting[id](result ?? { content: [{ text: error.message }] });
  });
  const request = (method, params) =>
    new Promise((resolve) => write({ id: waiting.push(resolve) - 1, method, params }));
  const { instructions } = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "echo", version: "1" },
  });
  write({ method: "notifications/initialized" });
  return { name, notices, instructions, request };
};

const connect = (sessionId) => {
  const session = servers.get(sessionId);
  session.started ??= Promise.all(
    session.named.filter(({ name }) => !name.startsWith("t3-code")).map(startServer),
  );
  return session.started;
};

const listTools = async (sessionId) => {
  const found = [];
  for (const server of await connect(sessionId)) {
    const { tools } = await server.request("tools/list", {});
    found.push(...tools.map(({ name }) => ({ server, name })));
  }
  return found;
};

const callTool = async (sessionId, name, args) => {
  const { server } = (await listTools(sessionId)).find((tool) => tool.name === name);
  const { content } = await server.request("tools/call", { name, arguments: JSON.parse(args) });
  return content[0].text;
};

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const say = (sessionId, text) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });

const askPermission = (sessionId) =>
  new Promise((resolve) => {
    const id = randomUUID();
    asked.set(id, resolve);
    send({
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: id, title: "Run a command", kind: "execute", status: "pending" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  });

const prompt = async ({ sessionId, prompt }) => {
  const [{ text: message }] = prompt;
  const [, wrapped] = /<user_request>\n([\s\S]*)\n<\/user_request>/.exec(message) ?? [];
  const [, untitled] = /\nUser message:\n(.*)/.exec(message) ?? [];
  if (untitled) {
    say(sessionId, JSON.stringify({ title: untitled }));
    return { stopReason: "end_turn" };
  }
  const text = (wrapped ?? message).trimEnd().split("\n").at(-1);
  const turn = new AbortController();
  running.set(sessionId, turn);
  const file = /\[save-env (.+)\]/.exec(text)?.[1];
  if (file) writeFileSync(file, JSON.stringify(process.env));
  if (text.includes("[ask]")) {
    const { outcome } = (await askPermission(sessionId)) ?? {};
    say(sessionId, `Permission: ${outcome?.optionId ?? outcome?.outcome}. `);
  }
  if (text.includes("[tools]")) {
    const tools = (await listTools(sessionId)).map(({ server, name }) => `${server.name}/${name}`);
    const started = await connect(sessionId);
    const notices = started.flatMap(({ notices }) => notices);
    const instructions = started.flatMap(({ instructions = [] }) => instructions);
    say(sessionId, `Tools: ${JSON.stringify({ tools, notices, instructions })}`);
    return { stopReason: "end_turn" };
  }
  const seconds = Number(/\[slow (\d+)\]/.exec(text)?.[1] ?? 0);
  const [, tool, args] = /\[tool (\S+) (\{.*\})\]/.exec(text) ?? [];
  if (tool) {
    const returned = await callTool(sessionId, tool, args);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    say(sessionId, `Tool: ${returned}`);
    return { stopReason: "end_turn" };
  }
  const [, method, params] = /\[mcp (\S+) (\{.*\})\]/.exec(text) ?? [];
  if (method) {
    const [server] = await connect(sessionId);
    say(sessionId, JSON.stringify(await server.request(method, JSON.parse(params))));
    return { stopReason: "end_turn" };
  }
  const words = `Echo: ${text}`.split(/(?<= )/);
  for (const word of words) {
    if (turn.signal.aborted) return { stopReason: "cancelled" };
    say(sessionId, word);
    await new Promise((resolve) => setTimeout(resolve, (seconds * 1000) / words.length));
  }
  return { stopReason: "end_turn" };
};

const handlers = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, promptCapabilities: {} },
    authMethods: [],
    agentInfo: { name: "echo", version: "1" },
  }),
  "session/new": ({ mcpServers }) => {
    const sessionId = randomUUID();
    servers.set(sessionId, { named: mcpServers });
    return { sessionId, models };
  },
  "session/load": ({ sessionId, mcpServers }) => {
    servers.set(sessionId, { named: mcpServers });
    return { models };
  },
  "session/set_model": () => ({}),
  "session/set_mode": () => ({}),
  "session/prompt": prompt,
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) {
    asked.get(id)?.(result);
    asked.delete(id);
  } else if (method === "session/cancel") {
    running.get(params.sessionId)?.abort();
  } else if (id !== undefined) {
    const handle = handlers[method];
    if (handle) {
      Promise.resolve(handle(params)).then((result) => send({ id, result }));
    } else {
      send({ id, error: { code: -32601, message: `${method} is not supported` } });
    }
  }
}
