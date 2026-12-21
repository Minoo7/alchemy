import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
if (!process.env.OPENAI_API_KEY || !process.argv[2])
  throw Error("Set OPENAI_API_KEY and pass the unpacked SDK directory");
const root = process.argv[2] + "/dist/";
const { AgentRuntime, GateLog } = await import(pathToFileURL(root + "index.js"));
const { create } = await import(pathToFileURL(root + "HostCells.js"));
const { open } = await import(pathToFileURL(root + "node/Sql.js"));
const sql = open(":memory:");
const wasm = await WebAssembly.compile(readFileSync(root + "nanocode_wasm.wasm"));
const endpoint = "https://api.openai.com/v1/responses";
const model = "gpt-5.4-mini";
const scope = "session";
const agents = ["LIME", "PINE"];
const submit = (marker) => 'await tools.submit_result({output:"' + marker + '"});';
const tasks = agents.map((marker) => ({
  harness: null,
  model: null,
  output_contract: { kind: "string" },
  reasoning_mode: null,
  role: "worker",
  task:
    "Your unique leaf word is " +
    marker +
    ". Report just your leaf word by running this exact code in exec: " +
    submit(marker),
  thinking: null,
}));
const instructions = tasks
  .map((task) => "text(JSON.stringify(await tools.spawn_agent(" + JSON.stringify(task) + ")));")
  .join("\n");
const config = {
  scope,
  session_id: "c23e8769-97fd-49c3-9586-533459d3edb6",
  provider: "claude",
  model,
  endpoint,
  subscription: false,
  code_mode: true,
  claude_orchestration: "code_mode",
  host_cells: true,
  workspace_tools: "none",
  subagents: true,
  subagent_facts: "resume",
  max_concurrent_subagents: 3,
  hands: false,
  tools: [],
};
const clean = (s) =>
  s
    .replace(/^\s*\/\/ @exec:.*$/gm, "")
    .replaceAll("\\", "")
    .replace(/\s+/g, "")
    .replace(/["']/g, "")
    .replace(/;/g, "");
let count = 0,
  nested = 0;
async function start() {
  const runtime = await AgentRuntime.instantiate(wasm, GateLog.scoped(sql, "nc_children_"), {
    published() {},
  });
  const cells = create({
    evaluate: async (source, globals) => {
      if (clean(source) === clean(instructions)) {
        assert.equal(++nested, 1);
        for (const task of tasks)
          globals.text(JSON.stringify(await globals.tools.spawn_agent(task)));
        return;
      }
      const output = agents.find((marker) => clean(submit(marker)) === clean(source));
      if (!output) {
        console.log("Unexpected cell", source.slice(0, 800));
        throw Error("Use exactly the supplied code.");
      }
      await globals.tools.submit_result({ output });
    },
  });
  await runtime.open(config, {
    cells,
    async dispatch(req, signal) {
      assert.equal(req.endpoint, endpoint);
      const body = await new Response(req.body).text();
      const obj = JSON.parse(body);
      if (++count > 16) throw Error("Request cap");
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env.OPENAI_API_KEY,
          "content-type": "application/json",
        },
        body,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      });
      console.log(
        "model",
        obj.model,
        "bytes",
        Buffer.byteLength(body),
        "status",
        response.status,
        "tools",
        obj.tools?.map((t) => t.name)?.slice(0, 5),
      );
      if (!response.ok) throw Error("API error " + (await response.json()).error?.code);
      return response;
    },
  });
  return runtime;
}
let runtime = await start();
try {
  const id = "nested";
  await runtime.submit(scope, {
    request_id: id,
    prompt:
      "This is a test of two workers spawned together. Use exec ONCE with the following code exactly, verbatim with no additions. Wait for any running cell with wait. After it returns, answer with the handles you received. Do not retry spawns or do other actions.\n" +
      instructions,
    metadata: {},
  });
  for (let i = 0; i < 30; i++) {
    const pending = (await runtime.pending(scope))[0];
    if (pending) await runtime.drive(pending.report.request_id);
    const list = await runtime.subagents.agents();
    if (
      !pending &&
      list.length === 2 &&
      list.every((a) => ["failed", "completed"].includes(a.status.state))
    )
      break;
    await new Promise((r) => setTimeout(r, 300));
  }
  const report = (await runtime.turn(scope, id))?.report;
  console.log("turn", report.status, report.ok?.message?.slice(0, 220));
  const before = await runtime.subagents.agents();
  const brief = (entries) =>
    entries.map(({ agent_id, session_id, status }) => ({ agent_id, session_id, status }));
  console.log("warm", brief(before));
  assert.equal(nested, 1);
  assert.deepEqual(
    before.map((a) => a.status),
    agents.map((output) => ({ state: "completed", output })),
  );
  assert.ok(before.every((a) => a.session_id));
  assert.notEqual(before[0].session_id, before[1].session_id);
  console.log("settled", await runtime.settle());
  await runtime.dispose();
  runtime = await start();
  const after = await runtime.subagents.agents();
  console.log("cold", brief(after));
  assert.deepEqual(
    after.map((a) => a.session_id),
    before.map((a) => a.session_id),
  );
  const { agent_id, session_id } = before[0];
  await assert.rejects(
    runtime.subagents.sideQuestion(agent_id, {
      session_id: before[1].session_id,
      question: "What is your leaf word?",
    }),
    /names child session/,
  );
  await assert.rejects(
    runtime.subagents.setBudget(agent_id, 5, { session_id: before[1].session_id }),
    /names child session/,
  );
  console.log("stale budget rejected");
  const answer = await runtime.subagents.sideQuestion(agent_id, {
    session_id,
    question: "What was your unique leaf word? Reply with that one word.",
  });
  console.log("side answer", answer.text);
  assert.match(answer.text, /LIME/i);
  assert.deepEqual(brief(after), brief(before));
  await runtime.dispose();
  runtime = await start();
  const other = after[1];
  const second = await runtime.subagents.sideQuestion(other.agent_id, {
    session_id: other.session_id,
    question: "What was your unique leaf word? Reply with that one word.",
  });
  assert.match(second.text, /PINE/i);
  console.log(
    "Both nested children retained their completed results and answered cold side questions",
  );
} finally {
  await runtime.dispose();
  sql.close();
}
