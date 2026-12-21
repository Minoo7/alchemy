import { type Contracts, Remote } from "nanocode-ts";
import { Relay, type Subagents as ChildApi } from "nanocode-ts/client";
import * as Cloudflare from "nanocode-ts/cloudflare/transport";

// The SDK's browser utilities, unchanged. `Plans` is left out because an
// Alchemy agent serves no provider sign-in routes.
export {
  Capabilities,
  CodeEdit,
  Config,
  Diff,
  EventLog,
  LiveEvent,
  Markdown,
  Pickers,
  Relay,
  Retry,
  Reuse,
  Selection,
  ServerEvents,
  Subagents,
  Syntax,
  TabLeader,
  Tool,
  Transcript,
  Transport,
} from "nanocode-ts/client";

export { ReconnectExhaustedError } from "nanocode-ts/cloudflare/transport";

/**
 * Creates the SDK transport for an Alchemy-deployed runner URL. It supports
 * streaming, resume, attachments, hands and subagents.
 */
export function create(options: Options): Client {
  if (!options.url) return Cloudflare.create(options);
  return Cloudflare.create({ ...options, url: runnerUrl(options.url).href });
}

function runnerUrl(base: string) {
  const url = new URL(base);
  if (url.username || url.password) throw new Error("Credentials are not allowed in the URL");
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("Invalid URL protocol");
  url.pathname = url.pathname.replace(/\/?$/, "/");
  url.search = "";
  url.hash = "";
  return url;
}
export type Options = Cloudflare.create.Options;
export type Client = Cloudflare.create.ReturnType;
export type Model = Cloudflare.Model;

export type SocketFrame =
  | { type: "event"; event: { seq: number; [key: string]: unknown } }
  | { type: "live"; events: unknown[] }
  | { type: "turn" | "cancel"; request_id: string; status: number; body: unknown }
  | { type: "warm"; warmed: boolean }
  | { type: "error"; error: string };

export interface SocketOptions {
  url: string;
  session: string;
  token?: string;
  after?: number;
  live?: boolean;
  reconnect?: { attempts: number; delayMs: number };
  onOpen?(): void;
  onFrame(frame: SocketFrame): void;
  onClose?(event: CloseEvent): void;
}

/** Opens the session's WebSocket. Commands are never replayed on reconnect. */
export function socket(options: SocketOptions) {
  let cursor = options.after ?? 0;
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Invalid cursor");
  if (!options.session || options.session.includes("\0")) throw new Error("Invalid session name");
  if (
    options.reconnect &&
    (!Number.isSafeInteger(options.reconnect.attempts) ||
      options.reconnect.attempts < 0 ||
      !Number.isFinite(options.reconnect.delayMs) ||
      options.reconnect.delayMs < 0)
  )
    throw new Error("Invalid reconnect bounds");
  let opened = false;
  let connection: WebSocket;
  let closed = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connect = () => {
    const url = new URL(
      Relay.socketUrl(`sessions/${encodeURIComponent(options.session)}/socket`, {
        base: runnerUrl(options.url).href,
      }),
    );
    url.searchParams.set("after", String(cursor));
    if (options.live) url.searchParams.set("live", "1");
    connection = new WebSocket(
      url,
      options.token ? Remote.bearerProtocols(options.token) : undefined,
    );
    connection.onopen = () => {
      if (!closed && !opened) {
        opened = true;
        options.onOpen?.();
      }
    };
    connection.onmessage = (message) => {
      let frame: SocketFrame;
      try {
        frame = JSON.parse(message.data);
      } catch {
        return;
      }
      if (!frame || typeof frame.type !== "string" || closed) return;
      if (frame.type === "event") {
        if (!Number.isSafeInteger(frame.event?.seq) || frame.event.seq <= cursor) return;
        cursor = frame.event.seq;
        attempts = 0;
      }
      options.onFrame(frame);
    };
    connection.onclose = (event) => {
      if (!closed && event.code !== 1008 && attempts < (options.reconnect?.attempts ?? 0)) {
        attempts++;
        timer = setTimeout(connect, options.reconnect?.delayMs ?? 0);
      } else if (!closed) options.onClose?.(event);
    };
  };
  connect();
  const send = (frame: object) => {
    if (closed || connection.readyState !== WebSocket.OPEN) throw new Error("Socket is not open");
    connection.send(JSON.stringify(frame));
  };
  return {
    cursor: () => cursor,
    turn: (
      input: Model & {
        request_id: string;
        prompt: string;
        steer?: boolean;
        claude_orchestration?: Contracts.ClaudeOrchestration;
        codex_orchestration?: Contracts.CodexOrchestration;
        hand?: string;
        /** Workspace paths of images to attach to the prompt. */
        images?: string[];
        /** Workspace paths of documents, such as PDFs, to attach to the prompt. */
        files?: string[];
      },
    ) => send({ ...input, type: "turn" }),
    cancel: (request_id: string) => send({ type: "cancel", request_id }),
    warm: () => send({ type: "warm" }),
    close: () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      connection.close();
    },
  };
}

/**
 * Bind child operations to the authenticated session endpoint of a private
 * Worker. The callback receives the path relative to the session. Callers
 * own credentials and translate HTTP failures before returning decoded JSON.
 */
export function childClient(request: (suffix: string, init: RequestInit) => Promise<unknown>): {
  subagents: Required<ChildApi.Control>;
} {
  return {
    subagents: {
      ...Cloudflare.childControls(request),
      async agents({ signal }: ChildApi.agents.Options = {}) {
        const agents: Contracts.AgentDirectoryEntry[] = [];
        let after = 0;
        for (;;) {
          const suffix = after ? "subagents?after=" + after : "subagents";
          const page = (await request(suffix, { signal })) as Contracts.AgentDirectoryPage;
          agents.push(...page.agents);
          const next = page.next_after_agent_id;
          if (next == null) return agents;
          if (!Number.isSafeInteger(next) || next <= after)
            throw Error("Child cursor did not advance");
          after = next;
        }
      },
    },
  };
}
