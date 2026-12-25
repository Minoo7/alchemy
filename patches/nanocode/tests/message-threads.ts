import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AgentRuntime } from "../dist/index.js";
import { open } from "../dist/node/Sql.js";

type Sent = {
  messages: unknown[];
  system?: unknown;
  thread?: { type: string; previous_message_id?: string };
};

function reply(id: string) {
  const events = [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        usage: { input_tokens: 8, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

for (const threads of [false, true])
  test("A thread sends new messages only and recovers when it expires: " + threads, async () => {
    const module = await WebAssembly.compile(
      readFileSync(new URL("../dist/nanocode_wasm_front.wasm", import.meta.url)),
    );
    const sql = open(":memory:");
    const runtime = await AgentRuntime.instantiate(module, sql, { published() {} });
    const sent: Sent[] = [];
    try {
      await runtime.open(
        {
          workspace: "/workspace",
          scope: "s",
          session_id: "01a22500-0000-7000-8000-000000000002",
          provider: "claude",
          model: "claude-opus-5-5",
          endpoint: "https://api.anthropic.com/v1/messages",
          subscription: false,
          code_mode: false,
          hands: false,
          tools: [],
          ...(threads ? { message_threads: true } : {}),
        },
        {
          dispatch: async ({ body }) => {
            const request: Sent = await new Response(body).json();
            sent.push(request);
            if (threads && sent.length === 3)
              return Response.json(
                {
                  type: "error",
                  error: {
                    type: "not_found_error",
                    message: "No thread state was found for the requested previous_message_id.",
                    details: { error_code: "thread_not_found" },
                  },
                },
                { status: 404 },
              );
            return reply("m" + sent.length);
          },
        },
      );
      for (const turn of ["1", "2", "3"]) {
        await runtime.submit("s", { request_id: turn, prompt: "go " + turn, metadata: {} });
        while ((await runtime.pending("s")).length) await runtime.drive(turn);
        assert.equal((await runtime.turn("s", turn))?.report.status, "completed");
      }
      assert.deepEqual(
        sent.map((r) => r.thread),
        threads
          ? [
              { type: "create" },
              { type: "continue", previous_message_id: "m1" },
              { type: "continue", previous_message_id: "m2" },
              { type: "create" },
            ]
          : [undefined, undefined, undefined],
      );
      const last = sent.at(-1)!;
      assert.ok(last.system);
      assert.ok(last.messages.length >= 5);
      if (threads) {
        assert.equal(sent[1].system, undefined);
        assert.equal(sent[1].messages.length, 1);
      }
    } finally {
      await runtime.dispose();
      sql.close();
    }
  });
