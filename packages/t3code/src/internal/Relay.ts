/**
 * Takes an agent's messages to the tools of the app's program. T3 Code hands it
 * to agents as an MCP server on stdin and stdout, the only kind every agent can
 * start, and it passes each message on over HTTP. Every agent session runs one,
 * so it is plain Node and small.
 */

import * as http from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { THREAD_HEADER, TOOLS_TOKEN_ENV, TOOLS_URL_ENV } from "./AppDirectory.ts";

interface Message {
  /** Missing on a notification, which gets no reply. */
  readonly id?: string | number;
  /** Missing on a reply to the program. */
  readonly method?: string;
}

/** How long a message waits for the program, which may be starting again. */
const PROGRAM_WAIT_MS = 10_000;
const SESSION_HEADER = "mcp-session-id";

const url = process.env[TOOLS_URL_ENV] ?? "";
// T3 Code gives it to the agent's process, and most agents pass it on.
const thread = process.env.T3CODE_THREAD_ID;

/** What the agent opened its session with, to open another after a restart. */
let initialize: Message | undefined;
let session: string | undefined;

const write = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const post = (message: Message, session: string | undefined) =>
  new Promise<http.IncomingMessage>((resolve, reject) => {
    const headers = {
      authorization: `Bearer ${process.env[TOOLS_TOKEN_ENV]}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(session && { [SESSION_HEADER]: session }),
      ...(thread && { [THREAD_HEADER]: thread }),
    };
    // On a connection of its own, so a refused one means that nothing was sent.
    http
      .request(url, { method: "POST", agent: false, headers }, resolve)
      .on("error", reject)
      .end(JSON.stringify(message));
  });

const LOST = "Lost the connection to the app. The call may have run.";

/** Sends a message again while the program is down, but not a call that may have run. */
const deliver = async (message: Message, session: string | undefined) => {
  const deadline = Date.now() + PROGRAM_WAIT_MS;
  for (;;) {
    try {
      return await post(message, session);
    } catch (error) {
      const refused = (error as NodeJS.ErrnoException).code === "ECONNREFUSED";
      if (!refused && message.method === "tools/call") throw new Error(LOST, { cause: error });
      if (Date.now() > deadline) {
        throw new Error("The app's server program is not running", { cause: error });
      }
    }
    await sleep(200);
  }
};

const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };

const start = async (message: Message) => {
  const response = await deliver(message, undefined);
  session = response.headers[SESSION_HEADER] as string | undefined;
  return response;
};

let renewal = Promise.resolve();
/** Opens a session with a program that has started again, once for all that wait. */
const renew = (lost: string) => {
  renewal = renewal
    .then(async () => {
      if (session !== lost || !initialize) return;
      (await start(initialize)).resume();
      (await deliver(INITIALIZED, session)).resume();
      // An edit may have been what restarted it.
      write({ method: "notifications/tools/list_changed" });
    })
    .catch(() => {});
  return renewal;
};

/** Passes a reply on, a message on each line, whether it came as JSON or as events. */
const reply = async (response: http.IncomingMessage) => {
  response.setEncoding("utf8");
  let text = "";
  const lines = (chunk: string) => {
    const all = (text + chunk).split("\n");
    text = all.pop()!;
    for (const line of all) {
      const json = line.replace(/^data: /, "");
      if (/^[{[]/.test(json)) process.stdout.write(`${json}\n`);
    }
  };
  try {
    for await (const chunk of response) lines(chunk);
  } catch (error) {
    throw new Error(LOST, { cause: error });
  }
  lines("\n");
};

const send = async (message: Message) => {
  if (message.method === "initialize") {
    initialize = message;
    return start(message);
  }
  const used = session;
  const response = await deliver(message, used);
  // It didn't run the message, because it doesn't know the session.
  if (response.statusCode !== 404 || used === undefined) return response;
  response.resume();
  await renew(used);
  return deliver(message, session);
};

const handle = async (message: Message) => {
  try {
    const response = await send(message);
    if (response.statusCode! < 400) return await reply(response);
    response.resume();
    if (response.statusCode! >= 500 && message.method === "tools/call") throw new Error(LOST);
    throw new Error(`The app refused the message (${response.statusCode})`);
  } catch (error) {
    if (message.id === undefined || !message.method) return;
    write({ id: message.id, error: { code: -32000, message: (error as Error).message } });
  }
};

let opened = Promise.resolve();
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line) as Message;
  // Calls run side by side, but none before the session is open.
  const handled = opened.then(() => handle(message));
  if (/initialize/.test(message.method ?? "")) opened = handled;
}
process.exit();
