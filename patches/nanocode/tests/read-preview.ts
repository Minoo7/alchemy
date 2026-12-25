import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { AgentRuntime } from "../dist/index.js";
import { open } from "../dist/node/Sql.js";

function png(size: number) {
  function word(value: number) {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(value);
    return out;
  }
  function chunk(name: string, data: Buffer) {
    const payload = Buffer.concat([Buffer.from(name), data]);
    return Buffer.concat([word(data.length), payload, word(crc32(payload))]);
  }
  // Noise does not compress, so a large image has to become a JPEG.
  const rows = Buffer.alloc((3 * size + 1) * size);
  for (let at = 0, seed = 1; at < rows.length; at++)
    if (at % (3 * size + 1)) rows[at] = (seed = (seed * 48271) % 2147483647) & 31;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([word(size), word(size), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(rows, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function jpegSize(data: Buffer) {
  for (let at = 2; ; at += 2 + data.readUInt16BE(at + 2))
    if ([0xc0, 0xc1, 0xc2].includes(data[at + 1]))
      return [data.readUInt16BE(at + 7), data.readUInt16BE(at + 5)];
}

function answer(step: number) {
  const read = step < 3;
  const input =
    step === 2
      ? { file_path: "/workspace/plan.pdf", pages: "1-2" }
      : { file_path: "/workspace/" + step + ".png" };
  const events = [
    {
      type: "message_start",
      message: {
        id: "m" + step,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        usage: { input_tokens: 8, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: read
        ? { type: "tool_use", id: "r" + step, name: "Read", input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: read
        ? { type: "input_json_delta", partial_json: JSON.stringify(input) }
        : { type: "text_delta", text: "ok" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: read ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 4 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("Claude Read bounds images as Claude Code does and keeps small inputs", async () => {
  const module = await WebAssembly.compile(
    readFileSync(new URL("../dist/nanocode_wasm_front.wasm", import.meta.url)),
  );
  const sql = open(":memory:");
  const runtime = await AgentRuntime.instantiate(module, sql, { published() {} });
  const large = png(2100),
    small = png(8);
  let step = 0;
  let images: { media_type: string; data: string }[] = [];
  try {
    await runtime.open(
      {
        workspace: "/workspace",
        scope: "s",
        session_id: "01a22500-0000-7000-8000-000000000001",
        provider: "claude",
        model: "claude-opus-5-5",
        endpoint: "https://api.anthropic.com/v1/messages",
        subscription: false,
        code_mode: false,
        hands: false,
        tools: [],
      },
      {
        workspace: {
          exists: async () => true,
          read: async () => null,
          readBytes: async (path) => (path.endsWith("0.png") ? large : small),
          readPdf: async () => {
            return { pageCount: 2, images: [images[0].data, images[0].data] };
          },
          write: async () => assert.fail(),
          remove: async () => assert.fail(),
          run: async () => assert.fail(),
        },
        dispatch: async ({ body }) => {
          const { messages } = await new Response(body).json();
          images = messages
            .flatMap((m) => m.content)
            .flatMap((b) => b.content ?? [])
            .filter((b) => b.type === "image")
            .map((b) => b.source);
          return answer(step++);
        },
      },
    );
    await runtime.submit("s", { request_id: "turn", prompt: "go", metadata: {} });
    while ((await runtime.pending("s")).length) await runtime.drive("turn");
    assert.equal((await runtime.turn("s", "turn"))?.report.status, "completed");
    assert.equal(images.length, 4);
    assert.equal(images[0].media_type, "image/jpeg");
    assert.ok(images[0].data.length <= (500_000 * 4) / 3 + 4);
    assert.deepEqual(jpegSize(Buffer.from(images[0].data, "base64")), [1932, 1932]);
    assert.equal(images[1].data, small.toString("base64"));
    assert.equal(images[2].media_type, "image/jpeg");
    assert.equal(images[2].data, images[0].data);
    assert.equal(images[3].data, images[0].data);
    assert.deepEqual(large, png(2100));
  } finally {
    await runtime.dispose();
    sql.close();
  }
});
