import type { Contracts } from "nanocode-ts";
import { agentEvent, toolResult } from "./history.ts";

/**
 * Text of a session a trace may carry, with where it comes from: a turn's
 * `prompt` and `reply`, a model's `completion`, a tool's arguments and result,
 * a `subagent`'s task and output, or an `error` message.
 */
export interface TraceContent {
  readonly kind:
    | "prompt"
    | "reply"
    | "completion"
    | "tool_arguments"
    | "tool_result"
    | "subagent"
    | "error";
  readonly text: string;
  /**
   * The tool of `tool_arguments` and `tool_result`. A Code Mode cell is the tool
   * `exec` or `wait`, and its text can repeat what any tool it called returned.
   */
  readonly tool?: string;
}

export interface Usage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly reasoning?: number;
}

/** What one agent did, as the journal keeps it. `agent` is a subagent's ID. */
export type Entry = { readonly agent?: number } & (
  | { readonly type: "run" }
  | {
      readonly type: "model";
      readonly id?: string;
      readonly index?: number;
      readonly model: string;
      readonly ms: number;
      readonly firstMs?: number;
      readonly status?: string;
      readonly usage?: Usage;
      readonly failed?: boolean;
      readonly error?: string;
    }
  | { readonly type: "text"; readonly index?: number; readonly text?: string }
  | {
      readonly type: "call";
      readonly id: string;
      readonly parent?: string;
      readonly tool: string;
      readonly input?: string;
    }
  | {
      readonly type: "result";
      readonly id: string;
      readonly parent?: string;
      readonly tool: string;
      readonly ms: number;
      readonly failed: boolean;
      readonly output?: string;
      readonly spawned?: number;
    }
  | {
      readonly type: "spawn";
      readonly agent: number;
      readonly parent?: number;
      readonly input?: string;
    }
  | {
      readonly type: "settled";
      readonly agent: number;
      readonly state: string;
      readonly output?: string;
      readonly error?: string;
    }
  | {
      readonly type: "end";
      readonly status: string;
      readonly code?: string;
      readonly input?: string;
      readonly output?: string;
      readonly error?: string;
    }
);

/** The published events `entryOf` reads. The SDK delivers other types without their payload. */
export const traced = [
  "run.started",
  "model.call.completed",
  "model.call.failed",
  "assistant.message",
  "tool.call",
  "tool.result",
];

const limit = 65_536;

/** Decides one text. Text is dropped unless the policy returns it. */
const capture =
  (content: boolean | ((content: TraceContent) => string | undefined) | undefined) =>
  (kind: TraceContent["kind"], text: string | undefined, tool?: string): string | undefined => {
    if (!content || text === undefined) return;
    try {
      const kept = content === true ? text : content({ kind, text, tool });
      if (typeof kept !== "string") return;
      return kept.length > limit
        ? `${kept.slice(0, limit - 64)}… [${kept.length - limit + 64} characters omitted]`
        : kept;
    } catch {
      // A redactor that fails must not let the text through.
    }
  };

/**
 * Applies the content policy to an entry. An entry passes before it is stored
 * and again before it is exported, by when the policy may be a stricter one.
 */
export const redactor = (content: Parameters<typeof capture>[0]) => {
  const keep = capture(content);
  return (entry: Entry): Entry => {
    switch (entry.type) {
      case "run":
        return entry;
      case "model":
        return { ...entry, error: keep("error", entry.error) };
      case "text":
        return { ...entry, text: keep("completion", entry.text) };
      case "call":
        return { ...entry, input: keep("tool_arguments", entry.input, entry.tool) };
      case "result":
        return { ...entry, output: keep("tool_result", entry.output, entry.tool) };
      case "spawn":
        return { ...entry, input: keep("subagent", entry.input) };
      case "settled":
        return {
          ...entry,
          output: keep("subagent", entry.output),
          error: keep("error", entry.error),
        };
      case "end":
        return {
          ...entry,
          input: keep("prompt", entry.input),
          output: keep("reply", entry.output),
          error: keep("error", entry.error),
        };
    }
  };
};

/** A value as the text of an entry. */
export const textOf = (value: unknown): string | undefined =>
  value === undefined || value === null
    ? undefined
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

type Payload = Record<string, unknown>;

interface Update {
  type: string;
  id: number;
  agent: { id: number; parent?: number | null; task?: string };
  event: { type: string; payload: Payload };
  status: { state: string; output?: unknown; error?: unknown };
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const number = (value: unknown) => (typeof value === "number" ? value : undefined);
const ms = (nanos: unknown) => (number(nanos) ?? 0) / 1e6;

function usageOf(value: unknown): Usage | undefined {
  if (!value) return;
  const usage = value as Record<string, number | undefined> & {
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
    output_tokens_details?: { reasoning_tokens?: number } | null;
  };
  return {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.input_tokens_details?.cached_tokens,
    cacheWrite: usage.input_tokens_details?.cache_write_tokens,
    reasoning: usage.output_tokens_details?.reasoning_tokens,
  };
}

// Code Mode reports whatever name a script called, even one no tool has.
const toolName = (value: unknown) =>
  typeof value === "string" && /^[\w.:/-]{1,128}$/.test(value) ? value : "unknown";

function agentEntry(type: string, p: Payload, model?: string): Entry | undefined {
  const id = String(p.call_id);
  const tool = toolName(p.tool);
  // A nested Code Mode call names its cell, or carries it in its own ID.
  const parent = text(p.parent_call_id) ?? (id.includes("/") ? id.split("/", 1)[0] : undefined);
  switch (type) {
    case "run.started":
      return { type: "run" };
    case "model.call.completed":
    case "model.call.failed": {
      // A recovered turn reports the calls it already made again, with no usage.
      if ((p.timing as { replayed?: boolean } | undefined)?.replayed) return;
      const first = number(p.time_to_first_output_ns);
      return {
        type: "model",
        id: text(p.response_id),
        index: number(p.call_index),
        model: model ?? String(p.model),
        ms: ms(p.duration_ns),
        firstMs: first === undefined ? undefined : first / 1e6,
        status: text(p.status),
        usage: usageOf(p.usage),
        failed: type === "model.call.failed" || undefined,
        error: textOf(p.error),
      };
    }
    case "assistant.message":
      return { type: "text", index: number(p.model_call_index), text: textOf(p.text) };
    case "tool.call":
      return { type: "call", id, parent, tool, input: textOf(p.arguments) };
    case "tool.result": {
      const { output, isError } = toolResult(p);
      const spawned = (p.structured_result as { agent_id?: unknown } | null | undefined)?.agent_id;
      return {
        type: "result",
        id,
        parent,
        tool,
        ms: ms(p.duration_ns),
        failed: isError,
        output: textOf(p.structured_result ?? (typeof p.result === "string" ? p.result : output)),
        spawned: tool === "spawn_agent" ? number(spawned) : undefined,
      };
    }
  }
}

/** The journal entry of a published event, if a trace shows it. `model` names an Effect model. */
export function entryOf(event: Contracts.LoggedEvent, model?: string): Entry | undefined {
  const own = agentEvent(event);
  if (own) return agentEntry(own.type, own.payload, model);
  const envelope = event.event as { source?: string; update?: Update } | undefined;
  if (envelope?.source !== "subagent" || !envelope.update) return;
  const { update } = envelope;
  switch (update.type) {
    case "added":
      return {
        type: "spawn",
        agent: update.agent.id,
        parent: update.agent.parent ?? undefined,
        input: textOf(update.agent.task),
      };
    case "event": {
      const entry = agentEntry(update.event.type, update.event.payload);
      return entry && { ...entry, agent: update.id };
    }
    case "completion":
      return {
        type: "settled",
        agent: update.id,
        state: update.status.state,
        output: textOf(update.status.output),
        error: textOf(update.status.error),
      };
  }
}
