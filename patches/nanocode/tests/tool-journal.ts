import * as Assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Contracts from "../dist/Contracts.js";
import * as Recovery from "../dist/internal/Recovery.js";

type Dispatched = Parameters<Contracts.RuntimeOptions["dispatch"]>[0];

const charge: Contracts.HostTool = {
  name: "charge",
  description: "Charge once.",
  parameters: {},
  effect: "external",
};
const subagent: Contracts.Subagent = { id: 1, parent: null, tree: 1, lineage: [1], budgets: [] };
const read: Contracts.HostTool = { name: "read", description: "Read.", parameters: {} };

const context = (
  call_id: string,
  subagent: Contracts.Subagent | null = null,
): Contracts.ToolCallContext => ({
  session_id: "s1",
  call_id,
  turn_id: "turn",
  model: "m",
  instruction_revision: null,
  origin: null,
  subagent,
});

// One durable journal shared by every runtime the test opens, as a host's database would be.
function journal(rows: Contracts.JournaledCall[] = []) {
  const calls = new Map(rows.map((row) => [row.context.call_id, { ...row, failed: false }]));
  const writes: string[] = [];
  const store: Contracts.ToolJournal = {
    async begin(name, context) {
      if (calls.has(context.call_id)) return false;
      calls.set(context.call_id, { name, context, failed: false });
      return true;
    },
    async failed(id) {
      writes.push("failed " + id);
      calls.get(id)!.failed = true;
    },
    async receipt(id, receipt) {
      writes.push("receipt " + id);
      calls.get(id)!.receipt = receipt;
    },
    async list() {
      return [...calls.values()]
        .filter((call) => !call.failed)
        .map(({ name, context, receipt }) => ({ name, context, receipt }));
    },
  };
  return { store, writes };
}

type Event = { type: string; payload: Record<string, unknown> };
const logged = (seq: number, event: Event): Contracts.LoggedEvent => ({
  seq,
  request_id: "turn",
  created_at: seq,
  event: { source: "agent", event },
});
const toolCall = (id: string, tool: string, args: unknown): Event => ({
  type: "tool.call",
  payload: { call_id: id, tool, arguments: args },
});
const toolResult = (id: string, tool: string, success: boolean): Event => ({
  type: "tool.result",
  payload: { call_id: id, tool, status: "completed", result: { success, output: "x" } },
});

async function open(options: {
  store: Contracts.ToolJournal;
  events?: Contracts.LoggedEvent[];
  receipts?: Record<string, unknown>;
  definitions?: Contracts.HostTool[];
}) {
  const ran: string[] = [];
  const recovered: string[] = [];
  const sent: Dispatched[] = [];
  let reads = 0;
  const tools: NonNullable<Contracts.RuntimeOptions["tools"]> = {
    async call(name, _input, _signal, context) {
      ran.push(name + " " + context.call_id);
      if (context.call_id.includes("fails")) throw new Error("declined");
      return "receipt " + context.call_id;
    },
    async recover(name, _signal, context) {
      recovered.push(name + " " + context.call_id);
      return options.receipts?.[context.call_id];
    },
  };
  const runtime = await Recovery.journaled({
    journal: options.store,
    tools,
    definitions: options.definitions ?? [charge, read],
    dispatch: async (request) => {
      sent.push(request);
      return new Response("ok");
    },
    log: () =>
      Recovery.sessionLog(async (after) => {
        reads++;
        const events = (options.events ?? []).filter((event) => event.seq > after);
        return { events, has_more: false, next_cursor: events.at(-1)?.seq ?? after };
      }),
  });
  const signal = new AbortController().signal;
  const dispatch = async (body: unknown, extra: Partial<Dispatched> = {}) => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    await runtime.dispatch(
      {
        provider: "claude",
        endpoint: "https://model.test",
        method: "POST",
        headers: [
          ["content-type", "application/json"],
          ["content-length", String(bytes.length)],
        ],
        body: bytes,
        length: bytes.length,
        origin: null,
        subagent: null,
        ...extra,
      },
      signal,
      {} as never,
    );
    const request = sent.at(-1)!;
    return {
      request,
      body: JSON.parse(new TextDecoder().decode(request.body as Uint8Array)),
    };
  };
  return {
    call: (name: string, id: string, subagent: Contracts.Subagent | null = null) =>
      runtime.tools.call(name, {}, signal, context(id, subagent)),
    dispatch,
    ran,
    recovered,
    reads: () => reads,
    tools: runtime.tools,
  };
}

const pending = (id: string, receipt?: string): Contracts.JournaledCall => ({
  name: "charge",
  context: context(id),
  ...(receipt === undefined ? {} : { receipt }),
});

describe("child sequence boundary", () => {
  test("child events start at the SDK boundary", () => {
    Assert.equal(Contracts.isChildSeq(Contracts.childSeqBase - 1), false);
    Assert.equal(Contracts.isChildSeq(Contracts.childSeqBase), true);
    Assert.equal(Contracts.isChildSeq(Contracts.childSeqBase + 7), true);
  });

  test("a session log stops where its children's events begin", async () => {
    const pages: Contracts.LogPage[] = [
      {
        events: [
          logged(1, toolCall("a", "charge", {})),
          logged(2, toolResult("a", "charge", false)),
        ],
        has_more: true,
        next_cursor: 2,
      },
      {
        events: [
          logged(3, toolResult("b", "charge", true)),
          logged(Contracts.childSeqBase + 1, toolResult("child", "charge", false)),
        ],
        has_more: true,
        next_cursor: Contracts.childSeqBase + 1,
      },
    ];
    const asked: number[] = [];
    const log = await Recovery.sessionLog(async (after) => {
      asked.push(after);
      return pages.shift()!;
    });
    Assert.deepEqual(asked, [0, 2]);
    Assert.deepEqual(log.calls, [{ id: "a", name: "charge", input: {} }]);
    Assert.deepEqual([...log.failed], ["a"]);
  });

  test("a log whose cursor does not advance is refused", async () => {
    await Assert.rejects(
      Recovery.sessionLog(async () => ({ events: [], has_more: true, next_cursor: 0 })),
      /cursor did not advance/,
    );
  });
});

describe("journaled host tools", () => {
  test("an external call runs once across a restart and settles from its receipt", async () => {
    const { store } = journal();
    const first = await open({ store });
    Assert.equal(await first.call("charge", "c1"), "receipt c1");
    await store.receipt("c1", "kept");

    const second = await open({ store });
    Assert.equal(await second.call("charge", "c1"), "kept");
    Assert.deepEqual(second.ran, []);
    Assert.deepEqual(second.recovered, []);
  });

  test("a repeated call with no receipt asks the host and never reruns", async () => {
    const { store } = journal();
    await (await open({ store })).call("charge", "c1");

    const confirmed = await open({ store, receipts: { c1: "confirmed" } });
    Assert.equal(await confirmed.call("charge", "c1"), "confirmed");
    Assert.deepEqual(confirmed.recovered, ["charge c1"]);

    const unknown = await open({ store });
    await Assert.rejects(unknown.call("charge", "c1"), /outcome unknown/);
    Assert.deepEqual([...confirmed.ran, ...unknown.ran], []);
  });

  test("a call that failed is never reconciled later", async () => {
    const { store, writes } = journal();
    const runtime = await open({ store });
    await Assert.rejects(runtime.call("charge", "fails-1"), /declined/);
    Assert.deepEqual(writes, ["failed fails-1"]);
    Assert.deepEqual(await store.list(), []);
  });

  test("a tool without an external effect is never journaled", async () => {
    const { store } = journal();
    const runtime = await open({ store });
    await runtime.call("read", "r1");
    await runtime.call("read", "r1");
    Assert.deepEqual(runtime.ran, ["read r1", "read r1"]);
    Assert.deepEqual(await store.list(), []);
  });

  test("a journal without recover is refused", async () => {
    await Assert.rejects(
      Recovery.journaled({
        journal: journal().store,
        tools: { call: async () => null },
        definitions: [charge],
        dispatch: async () => new Response(),
        log: async () => ({ calls: [], failed: new Set() }),
      }),
      /needs tools.recover/,
    );
  });
});

describe("replayed model requests", () => {
  test("with nothing journaled, requests pass through untouched", async () => {
    const runtime = await open({ store: journal().store });
    const { request } = await runtime.dispatch({ messages: [] });
    Assert.deepEqual(
      request.headers.map(([name]) => name),
      ["content-type", "content-length"],
    );
  });

  test("a Messages result the log settled as an error takes the confirmed receipt once", async () => {
    const { store, writes } = journal([pending("toolu_1"), pending("toolu_2")]);
    const runtime = await open({ store, receipts: { toolu_1: "paid" } });
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "stopped", is_error: true },
            { type: "tool_result", tool_use_id: "toolu_2", content: "done" },
          ],
        },
      ],
    };
    const first = await runtime.dispatch(body);
    Assert.deepEqual(first.body.messages[0].content, [
      { type: "tool_result", tool_use_id: "toolu_1", content: "paid", is_error: false },
      { type: "tool_result", tool_use_id: "toolu_2", content: "done" },
    ]);
    Assert.equal(
      first.request.headers.some(([name]) => name === "content-length"),
      false,
    );
    Assert.equal(first.request.length, (first.request.body as Uint8Array).length);
    await runtime.dispatch(body);
    Assert.deepEqual(runtime.recovered, ["charge toolu_1"]);
    Assert.deepEqual(writes, ["receipt toolu_1"]);
    Assert.equal(
      (await store.list()).find((c) => c.context.call_id === "toolu_1")?.receipt,
      "paid",
    );
  });

  test("a request without a provider is not corrected", async () => {
    const runtime = await open({ store: journal([pending("toolu_1")]).store, receipts: {} });
    await runtime.dispatch(
      {
        messages: [
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true }],
          },
        ],
      },
      { provider: null },
    );
    Assert.deepEqual(runtime.recovered, []);
  });

  test("an interrupted nested write is reported after its cell's output", async () => {
    const { store } = journal([
      pending("toolu_cell/code-1"),
      pending("toolu_cell/code-2"),
      { ...pending("toolu_cell/code-3"), context: context("toolu_cell/code-3", subagent) },
    ]);
    const runtime = await open({
      store,
      events: [
        logged(1, toolResult("toolu_cell/code-1", "charge", false)),
        logged(2, toolResult("toolu_cell/code-2", "charge", true)),
        logged(3, toolResult("toolu_cell/code-3", "charge", false)),
      ],
      receipts: { "toolu_cell/code-1": "paid", "toolu_cell/code-3": "child" },
    });
    const { body } = await runtime.dispatch({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_cell",
              content: [{ type: "text", text: "outcome unknown" }],
            },
          ],
        },
      ],
    });
    Assert.deepEqual(body.messages[0].content[0].content, [
      { type: "text", text: "outcome unknown" },
      {
        type: "text",
        text: "The host confirmed that nested call toolu_cell/code-1 (charge) completed before the interruption. Its result: paid",
      },
    ]);
    Assert.deepEqual(runtime.recovered, ["charge toolu_cell/code-1"]);
  });

  test("a Responses output is corrected only when the log recorded it as failed", async () => {
    const { store } = journal([
      pending("call_saved", "saved"),
      pending("call_failed"),
      pending("call_ok"),
      pending("exec/code-1"),
    ]);
    const runtime = await open({
      store,
      events: [
        logged(1, toolResult("call_failed", "charge", false)),
        logged(2, toolResult("call_ok", "charge", true)),
        logged(3, toolResult("exec/code-1", "charge", false)),
      ],
      receipts: { call_failed: "paid", call_ok: "wrong", "exec/code-1": "nested" },
    });
    const { body } = await runtime.dispatch({
      input: [
        { type: "function_call_output", call_id: "call_saved", output: "stopped" },
        { type: "function_call_output", call_id: "call_failed", output: "stopped" },
        { type: "function_call_output", call_id: "call_ok", output: "fine" },
        { type: "custom_tool_call_output", call_id: "exec", output: "unknown" },
      ],
    });
    Assert.deepEqual(
      body.input.map((item: { output: unknown }) => item.output),
      [
        "saved",
        "paid",
        "fine",
        "unknown\n\nThe host confirmed that nested call exec/code-1 (charge) completed before the interruption. Its result: nested",
      ],
    );
    Assert.deepEqual(runtime.recovered, ["charge call_failed", "charge exec/code-1"]);
  });

  test("a Gemini result without an ID is matched by its logged call", async () => {
    const { store } = journal([pending("initial-0-0")]);
    const runtime = await open({
      store,
      events: [
        logged(1, toolCall("initial-0-0", "charge", { nonce: 0 })),
        logged(2, toolCall("initial-0-1", "charge", { nonce: 1 })),
      ],
      receipts: { "initial-0-0": "paid" },
    });
    const gemini = (args: unknown[]) => ({
      contents: [
        { parts: args.map((a) => ({ functionCall: { name: "charge", args: a } })) },
        {
          parts: args.map(() => ({
            functionResponse: { name: "charge", response: { error: "outcome unknown" } },
          })),
        },
      ],
    });
    const responses = (body: { contents: { parts: { functionResponse?: unknown }[] }[] }) =>
      body.contents[1]!.parts.map((part) => part.functionResponse);

    const matched = await runtime.dispatch(gemini([{ nonce: 0 }, { nonce: 1 }]));
    Assert.deepEqual(responses(matched.body), [
      { name: "charge", response: { output: "paid" } },
      { name: "charge", response: { error: "outcome unknown" } },
    ]);

    // Arguments that no longer line up with the log name no call.
    const drifted = await runtime.dispatch(gemini([{ nonce: 9 }, { nonce: 1 }]));
    Assert.deepEqual(responses(drifted.body), [
      { name: "charge", response: { error: "outcome unknown" } },
      { name: "charge", response: { error: "outcome unknown" } },
    ]);

    // A child's request is never aligned with the session's own log.
    const child = await runtime.dispatch(gemini([{ nonce: 0 }, { nonce: 1 }]), { subagent });
    Assert.deepEqual(responses(child.body)[0], {
      name: "charge",
      response: { error: "outcome unknown" },
    });
  });

  test("a call the host cannot confirm is left as the log settled it, and not asked again", async () => {
    const { store, writes } = journal([pending("toolu_1")]);
    const runtime = await open({ store });
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "stopped", is_error: true },
          ],
        },
      ],
    };
    Assert.deepEqual((await runtime.dispatch(body)).body, body);
    await runtime.dispatch(body);
    Assert.deepEqual(runtime.recovered, ["charge toolu_1"]);
    Assert.deepEqual(writes, []);
  });

  test("the session log is read only when a nested or Responses call needs it", async () => {
    const runtime = await open({
      store: journal([pending("toolu_1", "paid")]).store,
      events: [logged(1, toolResult("toolu_1", "charge", false))],
    });
    await runtime.dispatch({
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "x", is_error: true }],
        },
      ],
    });
    Assert.equal(runtime.reads(), 0);
  });
});
