import type { Contracts } from "nanocode-ts";
import { agentEvent, toolResult } from "./history.ts";

/** Text of a session a trace may carry, with where it comes from. */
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
  /** The tool of `tool_arguments` and `tool_result`. */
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
  | { readonly type: "text"; readonly index?: number; readonly text: string }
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

/** Apply the capture policy to one text. Text is dropped unless the policy returns it. */
export const capture =
  (content: boolean | ((content: TraceContent) => string | undefined) | undefined) =>
  (kind: TraceContent["kind"], value: unknown, tool?: string): string | undefined => {
    if (!content || value === undefined || value === null) return;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    try {
      const kept = content === true ? text : content({ kind, text, tool });
      if (typeof kept !== "string") return;
      return kept.length > limit
        ? `${kept.slice(0, limit)}… [${kept.length - limit} characters omitted]`
        : kept;
    } catch {
      // A redactor that fails must not let the text through.
    }
  };

type Payload = Record<string, unknown>;

interface Update {
  type: string;
  id: number;
  agent: { id: number; parent?: number | null; task?: string };
  event: { type: string; payload: Payload };
  status: { state: string; output?: unknown };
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

function agentEntry(
  type: string,
  p: Payload,
  keep: ReturnType<typeof capture>,
  model?: string,
): Entry | undefined {
  const id = String(p.call_id);
  const tool = String(p.tool);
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
        error: keep("error", p.error),
      };
    }
    case "assistant.message": {
      const kept = keep("completion", p.text);
      return kept === undefined
        ? undefined
        : { type: "text", index: number(p.model_call_index), text: kept };
    }
    case "tool.call":
      return { type: "call", id, parent, tool, input: keep("tool_arguments", p.arguments, tool) };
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
        output: keep(
          "tool_result",
          p.structured_result ?? (typeof p.result === "string" ? p.result : output),
          tool,
        ),
        spawned: tool === "spawn_agent" ? number(spawned) : undefined,
      };
    }
  }
}

/** The journal entry of a published event, if a trace shows it. `model` names an Effect model. */
export function entryOf(
  event: Contracts.LoggedEvent,
  keep: ReturnType<typeof capture>,
  model?: string,
): Entry | undefined {
  const own = agentEvent(event);
  if (own) return agentEntry(own.type, own.payload, keep, model);
  const envelope = event.event as { source?: string; update?: Update } | undefined;
  if (envelope?.source !== "subagent" || !envelope.update) return;
  const { update } = envelope;
  switch (update.type) {
    case "added":
      return {
        type: "spawn",
        agent: update.agent.id,
        parent: update.agent.parent ?? undefined,
        input: keep("subagent", update.agent.task),
      };
    case "event": {
      const entry = agentEntry(update.event.type, update.event.payload, keep);
      return entry && { ...entry, agent: update.id };
    }
    case "completion":
      return {
        type: "settled",
        agent: update.id,
        state: update.status.state,
        output: keep("subagent", update.status.output),
      };
  }
}
