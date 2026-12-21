import assert from "node:assert/strict";
import { after, test } from "node:test";
import type * as Contracts from "../dist/Contracts.js";
import * as Gates from "../dist/postgres/Gates.js";
import * as Sql from "../dist/postgres/Sql.js";

const url = process.env.DATABASE_URL;
const schema = "nc_gates_" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
const host = url ? Sql.open(url, { schema }) : undefined;
after(async () => {
  if (!host) return;
  await host.transaction("log", "cleanup", [['DROP SCHEMA "' + schema + '" CASCADE']], "schema");
  await host.close();
});

const session = (id: string): Contracts.GateSession => ({ id, key: 0n });

// A gate whose last eight bytes are its check, as tip reads it.
function gate(check: bigint): Uint8Array {
  const bytes = new Uint8Array(16).fill(7);
  new DataView(bytes.buffer).setBigUint64(8, check, true);
  return bytes;
}

function digest(seed: number): Uint8Array {
  return new Uint8Array(32).map((_, index) => (seed + index) & 255);
}

// Each chunk is a 32-byte digest, an unsigned LEB128 length and its body.
function packed(...chunks: { hash: Uint8Array; body: Uint8Array }[]): Uint8Array {
  const bytes: number[] = [];
  for (const { hash, body } of chunks) {
    bytes.push(...hash);
    let length = body.length;
    do {
      bytes.push((length & 127) | (length > 127 ? 128 : 0));
      length >>>= 7;
    } while (length > 0);
    bytes.push(...body);
  }
  return Uint8Array.from(bytes);
}

async function append(
  shard: Contracts.GateShard,
  id: string,
  previous: Contracts.GateHead,
  options: { check?: bigint; chunks?: Uint8Array; compaction?: boolean } = {},
) {
  return shard.append({
    session: session(id),
    epoch: previous.epoch,
    seq: previous.last + 1,
    head: previous,
    compaction: options.compaction ?? false,
    gate: gate(options.check ?? 1n),
    chunks: options.chunks ?? new Uint8Array(),
  });
}

const shardOf = (gates: Gates.Gates) => gates.namespace.getByName("0");

test(
  "a gate commits with its chunks, and a chunk reads back by its digest",
  { skip: !host },
  async () => {
    await Gates.initialize(host!);
    const shard = shardOf(Gates.make(host!));
    const small = { hash: digest(1), body: Uint8Array.of(1, 2, 3) };
    const large = { hash: digest(2), body: new Uint8Array(300).fill(9) };

    const claimed = await shard.claim(session("chunks"));
    assert.deepEqual(claimed, { epoch: 1, last: 0, root: 0 });
    const appended = await append(shard, "chunks", claimed, {
      check: 0x0102030405060708n,
      chunks: packed(small, large),
    });
    assert.deepEqual(appended, { status: "committed", head: { epoch: 1, last: 1, root: 0 } });

    assert.deepEqual(await shard.tip(session("chunks")), {
      head: { epoch: 1, last: 1, root: 0 },
      check: 0x0102030405060708n,
    });
    const live = await shard.live(session("chunks"));
    assert.deepEqual(live.head, { epoch: 1, last: 1, root: 0 });
    assert.deepEqual(
      live.gates.map((bytes) => [...bytes]),
      [[...gate(0x0102030405060708n)]],
    );

    const bodies = await shard.chunks({
      session: session("chunks"),
      keys: [
        { seq: 1, ord: 1, hash: large.hash },
        { seq: 1, ord: 0, hash: small.hash },
      ],
    });
    assert.deepEqual(
      bodies.map((body) => [...body]),
      [[...large.body], [...small.body]],
    );
    await assert.rejects(
      Promise.resolve(
        shard.chunks({ session: session("chunks"), keys: [{ seq: 1, ord: 0, hash: digest(3) }] }),
      ),
      /digest mismatch/,
    );
  },
);

test(
  "a reclaimed session fences the previous writer, which stores nothing",
  { skip: !host },
  async () => {
    await Gates.initialize(host!);
    const shard = shardOf(Gates.make(host!));
    const first = await shard.claim(session("fenced"));
    const written = await append(shard, "fenced", first);
    assert.equal(written.status, "committed");
    if (written.status === "uncertain") return;

    const second = await shard.claim(session("fenced"));
    assert.deepEqual(second, { epoch: 2, last: 1, root: 0 });
    const stale = await append(shard, "fenced", written.head);
    assert.deepEqual(stale, { status: "fenced", head: { epoch: 2, last: 1, root: 0 } });
    assert.equal((await shard.live(session("fenced"))).gates.length, 1);

    const compacted = await append(shard, "fenced", second, { compaction: true });
    assert.deepEqual(compacted, { status: "committed", head: { epoch: 2, last: 2, root: 2 } });
    assert.equal((await shard.live(session("fenced"))).gates.length, 1);
    assert.equal(await shard.tip(session("missing")), null);
  },
);

test(
  "namespaces keep owners apart, and remove forgets one session but keeps templates",
  { skip: !host },
  async () => {
    await Gates.initialize(host!);
    const first = Gates.make(host!, { namespace: "first:" });
    const second = Gates.make(host!, { namespace: "second:" });
    for (const gates of [first, second]) {
      const shard = shardOf(gates);
      await append(shard, "shared", await shard.claim(session("shared")));
    }
    await shardOf(first).putTemplate({ digest: digest(4), body: Uint8Array.of(4) });

    await host!.transaction("log", "remove", first.remove("shared"));
    assert.deepEqual(await shardOf(first).live(session("shared")), {
      head: { epoch: 0, last: 0, root: 0 },
      gates: [],
    });
    assert.equal(await shardOf(first).tip(session("shared")), null);
    assert.deepEqual((await shardOf(second).live(session("shared"))).head, {
      epoch: 1,
      last: 1,
      root: 0,
    });
    assert.deepEqual([...(await shardOf(second).template(digest(4)))!], [4]);
    assert.equal(await shardOf(first).template(digest(5)), null);
  },
);

test("the tables option names the gate tables", { skip: !host }, async () => {
  await Gates.initialize(host!, { tables: "custom_nc_" });
  const [rows] = await host!.transaction(
    "log",
    "tables",
    [
      [
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE $2 ORDER BY table_name",
        schema,
        "custom\\_nc\\_%",
      ],
    ],
    "read",
  );
  assert.deepEqual(rows, [["custom_nc_gate"], ["custom_nc_head"], ["custom_nc_template"]]);
  const shard = shardOf(Gates.make(host!, { tables: "custom_nc_" }));
  assert.deepEqual(await shard.claim(session("custom")), { epoch: 1, last: 0, root: 0 });
  assert.throws(() => Gates.make(host!, { tables: "bad name" }), /tables must be/);
});
