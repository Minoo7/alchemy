import { sha256 } from "alchemy/Util/sha256";
import * as Effect from "effect/Effect";
import * as OtlpResource from "effect/observability/OtlpResource";
import type { TraceData } from "effect/observability/OtlpTracer";
import type { Entry } from "./traceEntries.ts";

type OtlpSpan = TraceData["resourceSpans"][number]["scopeSpans"][number]["spans"][number];
type Attributes = Record<string, unknown>;

/** What the traces of a session need of its stored identity. */
export interface TracedSession {
  readonly id: string;
  readonly active?: string;
  /** Set when Nanocode calls the model itself. */
  readonly native?: { readonly provider: string; readonly model: string };
  /** Attributes of the session's own model calls. */
  readonly trace?: Readonly<Record<string, string>>;
}

// The provider names OpenTelemetry's `gen_ai` conventions define.
const providers: Record<string, string | undefined> = {
  claude: "anthropic",
  codex: "openai",
  antigravity: "gcp.gemini",
};

/** A finished span. Keys are unique in the turn, and "" is the turn itself. */
export interface TurnSpan {
  readonly key: string;
  readonly parent?: string;
  readonly name: string;
  readonly client?: boolean;
  readonly start: number;
  readonly end: number;
  readonly attributes: Attributes;
  readonly error?: { readonly type: string; readonly message?: string };
}

type Entries<Type> = Extract<Entry, { type: Type }>;
type Part =
  | { type: "text"; content: string }
  | { type: "tool_call"; id: string; name: string; arguments?: string };
interface Agent {
  /** The model call whose text and tool calls may still arrive. */
  model?: { span: TurnSpan; index?: number; parts: Part[] };
  /** Text that arrived before its model call's completion did. */
  early: Entries<"text">[];
}

const agentKey = (agent: number | undefined) => (agent === undefined ? "" : `agent:${agent}`);
const message = (role: string, parts: readonly Part[]) => JSON.stringify([{ role, parts }]);
const said = (role: string, content: string | undefined) =>
  content === undefined ? undefined : message(role, [{ type: "text", content }]);

/**
 * Builds a turn's spans from its journal, read in order. Spans are taken from
 * `finished` as they complete, so a long turn is never in memory at once.
 */
export class TurnSpans {
  finished: TurnSpan[] = [];
  private models = 0;
  private start: number | undefined;
  private readonly agents = new Map<number | undefined, Agent>();
  private readonly calls = new Map<string, { at: number; entry: Entries<"call"> }>();
  private readonly closed = new Set<string>();
  private readonly spawned = new Map<number, string>();
  private readonly subagents = new Map<
    number,
    { start: number; end?: number; spawn?: Entries<"spawn">; settled?: Entries<"settled"> }
  >();

  private readonly conversation: string;
  private readonly request: string;
  /** Attributes of the session's own model calls. */
  private readonly attributes: Attributes;
  private readonly native: TracedSession["native"];

  constructor({ id, trace = {}, native }: TracedSession, request: string) {
    this.conversation = id;
    this.request = request;
    this.attributes = trace;
    this.native = native;
  }

  push(at: number, entry: Entry) {
    this.start ??= at;
    const agent = this.agent(entry.agent);
    if (entry.agent !== undefined && !this.subagents.has(entry.agent))
      this.subagents.set(entry.agent, { start: at });
    switch (entry.type) {
      case "run":
        this.closeModel(entry.agent);
        agent.early = [];
        return;
      case "model":
        return this.model(at, entry, agent);
      case "text": {
        const open = agent.model;
        if (entry.text === undefined) return;
        if (open && open.index === entry.index)
          open.parts.push({ type: "text", content: entry.text });
        else agent.early.push(entry);
        return;
      }
      case "call": {
        const key = this.toolKey(entry);
        if (this.closed.has(key) || this.calls.has(key)) return;
        this.calls.set(key, { at, entry });
        if (entry.parent === undefined && entry.input !== undefined)
          agent.model?.parts.push({
            type: "tool_call",
            id: entry.id,
            name: entry.tool,
            arguments: entry.input,
          });
        return;
      }
      case "result":
        return this.result(at, entry);
      case "spawn":
        this.subagents.get(entry.agent)!.spawn = entry;
        return;
      case "settled":
        Object.assign(this.subagents.get(entry.agent)!, { settled: entry, end: at });
        return;
      case "end":
        return this.end(at, entry);
    }
  }

  private agent(id: number | undefined) {
    let agent = this.agents.get(id);
    if (!agent) this.agents.set(id, (agent = { early: [] }));
    return agent;
  }

  private model(at: number, entry: Entries<"model">, agent: Agent) {
    this.closeModel(entry.agent);
    const { usage } = entry;
    const parts = agent.early
      .filter(({ index }) => index === entry.index)
      .flatMap(({ text }): Part[] => (text === undefined ? [] : [{ type: "text", content: text }]));
    agent.early = [];
    agent.model = {
      index: entry.index,
      parts,
      span: {
        // Call indexes restart with each run, and some gateways repeat response IDs.
        key: `model:${this.models++}`,
        parent: agentKey(entry.agent),
        name: `chat ${entry.model}`,
        client: true,
        start: at - entry.ms,
        end: at,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name":
            entry.agent === undefined || entry.model === this.native?.model
              ? providers[this.native?.provider ?? ""]
              : undefined,
          "gen_ai.conversation.id": this.conversation,
          "gen_ai.request.model": entry.model,
          "gen_ai.response.id": entry.id,
          "gen_ai.response.finish_reasons": entry.status && [entry.status],
          "gen_ai.response.time_to_first_chunk":
            entry.firstMs === undefined ? undefined : entry.firstMs / 1000,
          "gen_ai.usage.input_tokens": usage?.input,
          "gen_ai.usage.output_tokens": usage?.output,
          "gen_ai.usage.cache_read.input_tokens": usage?.cacheRead,
          "gen_ai.usage.cache_write.input_tokens": usage?.cacheWrite,
          "gen_ai.usage.reasoning.output_tokens": usage?.reasoning,
          ...(entry.agent === undefined ? this.attributes : {}),
        },
        error: entry.failed ? { type: "model_error", message: entry.error } : undefined,
      },
    };
  }

  private closeModel(id: number | undefined) {
    const agent = this.agent(id);
    if (!agent.model) return;
    const { span, parts } = agent.model;
    agent.model = undefined;
    this.finished.push({
      ...span,
      attributes: {
        ...span.attributes,
        "gen_ai.output.messages": parts.length ? message("assistant", parts) : undefined,
      },
    });
  }

  // Two agents of one turn may use the same call ID.
  private toolKey({ agent, id }: { agent?: number; id: string }) {
    return `tool:${agent ?? ""}:${id}`;
  }

  private result(at: number, entry: Entries<"result">) {
    const key = this.toolKey(entry);
    if (this.closed.has(key)) return;
    const call = this.calls.get(key);
    this.calls.delete(key);
    this.closed.add(key);
    if (entry.spawned !== undefined) this.spawned.set(entry.spawned, key);
    const start = call?.at ?? at - entry.ms;
    this.tool(entry, {
      input: call?.entry.input,
      output: entry.output,
      start,
      end: Math.max(at, start + entry.ms),
      error: entry.failed ? { type: "tool_error", message: entry.output } : undefined,
    });
  }

  private tool(
    call: { agent?: number; id: string; parent?: string; tool: string },
    {
      input,
      output,
      ...span
    }: Pick<TurnSpan, "start" | "end" | "error"> & Record<"input" | "output", string | undefined>,
  ) {
    this.finished.push({
      ...span,
      key: this.toolKey(call),
      parent:
        call.parent === undefined
          ? agentKey(call.agent)
          : this.toolKey({ agent: call.agent, id: call.parent }),
      name: `execute_tool ${call.tool}`,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": call.tool,
        "gen_ai.tool.call.id": call.id,
        "gen_ai.tool.call.arguments": input,
        "gen_ai.tool.call.result": output,
      },
    });
  }

  private end(at: number, entry: Entries<"end">) {
    for (const id of this.agents.keys()) this.closeModel(id);
    for (const { at: start, entry } of this.calls.values())
      this.tool(entry, {
        input: entry.input,
        output: undefined,
        start,
        end: at,
        error: { type: "unfinished", message: "The turn ended with no recorded result" },
      });
    this.calls.clear();
    for (const [id, { start, end, spawn, settled }] of this.subagents)
      this.finished.push({
        key: agentKey(id),
        parent: this.spawned.get(id) ?? agentKey(spawn?.parent),
        name: "invoke_agent subagent",
        start,
        end: end ?? at,
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.conversation.id": this.conversation,
          "gen_ai.agent.id": String(id),
          "nanocode.status": settled?.state,
          "gen_ai.input.messages": said("user", spawn?.input),
          "gen_ai.output.messages": said("assistant", settled?.output),
        },
        error:
          settled?.state === "failed"
            ? { type: "subagent_error", message: settled.error }
            : undefined,
      });
    const settled = entry.status === "completed" || entry.status === "cancelled";
    this.finished.push({
      key: "",
      name: "invoke_agent nanocode",
      start: this.start ?? at,
      end: at,
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "nanocode",
        "gen_ai.conversation.id": this.conversation,
        "nanocode.request.id": this.request,
        "nanocode.status": entry.status,
        "gen_ai.input.messages": said("user", entry.input),
        "gen_ai.output.messages": said("assistant", entry.output),
      },
      error: settled ? undefined : { type: entry.code ?? entry.status, message: entry.error },
    });
  }
}

/** The IDs of a turn's trace and its root span, the same each time the turn is exported. */
export const traceOf = Effect.fnUntraced(function* (session: string, request: string) {
  const traceId = (yield* sha256(JSON.stringify([session, request]))).slice(0, 32);
  return { traceId, spanId: yield* spanId(traceId, "") };
});

const spanId = (traceId: string, key: string) =>
  Effect.map(sha256(traceId + key), (hash) => hash.slice(0, 16));

const nanos = (millis: number) => String(BigInt(Math.round(millis * 1000)) * 1000n);

const resource = OtlpResource.make({ serviceName: "nanocode" });

export const otlp = Effect.fnUntraced(function* (traceId: string, turn: readonly TurnSpan[]) {
  const spans = yield* Effect.forEach(
    turn,
    Effect.fnUntraced(function* ({ key, parent, name, client, start, end, attributes, error }) {
      return {
        traceId,
        spanId: yield* spanId(traceId, key),
        parentSpanId: parent === undefined ? undefined : yield* spanId(traceId, parent),
        name,
        kind: client ? 3 : 1,
        startTimeUnixNano: nanos(start),
        endTimeUnixNano: nanos(end),
        attributes: OtlpResource.entriesToAttributes(
          Object.entries({ ...attributes, "error.type": error?.type }).filter(
            ([, value]) => value !== undefined,
          ),
        ),
        droppedAttributesCount: 0,
        events: [],
        droppedEventsCount: 0,
        status: error ? { code: 2, message: error.message } : { code: 1 },
        links: [],
        droppedLinksCount: 0,
      } satisfies OtlpSpan;
    }),
  );
  return {
    resourceSpans: [{ resource, scopeSpans: [{ scope: { name: "nanocode" }, spans }] }],
  } satisfies TraceData;
});
