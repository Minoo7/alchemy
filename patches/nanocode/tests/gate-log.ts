import assert from "node:assert/strict";
import { test } from "node:test";
import * as GateLog from "../dist/GateLog.js";
import * as Sql from "../dist/node/Sql.js";

const tables = (host: Sql.Host) =>
  host
    .transaction("store", "tables", [
      ["SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"],
    ])[0]!
    .map(([name]) => name);

test("a scoped host keeps each GateLog in tables named with its prefix", async () => {
  const host = Sql.open(":memory:");
  try {
    for (const [prefix, value] of [
      ["nc_a_", 1],
      ["nc_b_", 2],
    ] as const) {
      const scoped = GateLog.scoped(host, prefix);
      await scoped.transaction("log", "init", [
        [
          "CREATE TABLE IF NOT EXISTS nanocode_formats (component TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID",
        ],
        ["CREATE TABLE IF NOT EXISTS mws_gate (id INTEGER PRIMARY KEY, body BLOB)"],
        ["INSERT INTO nanocode_formats (component, version) VALUES (?1, ?2)", "gates", value],
      ]);
    }
    assert.deepEqual(tables(host), [
      "nc_a_mws_gate",
      "nc_a_nanocode_formats",
      "nc_b_mws_gate",
      "nc_b_nanocode_formats",
    ]);
    const versions = await GateLog.scoped(host, "nc_b_").transaction("log", "read", [
      ["SELECT version FROM nanocode_formats WHERE component = 'gates'"],
      ["SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'nanocode_formats'"],
      ["SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'mws_root'"],
    ]);
    assert.deepEqual(versions, [[[2]], [[1]], [[0]]]);
  } finally {
    host.close();
  }
});

test("a scoped host refuses schema changes outside the GateLog and creates nothing", () => {
  const host = Sql.open(":memory:");
  try {
    const scoped = GateLog.scoped(host, "nc_a_");
    for (const query of [
      "CREATE TABLE shared (id TEXT)",
      "CREATE INDEX mws_gate_body ON mws_gate (body)",
      "DROP TABLE alchemy_nanocode",
      "ALTER TABLE other ADD COLUMN images TEXT",
    ])
      assert.throws(
        () => scoped.transaction("log", "schema", [[query]]),
        /Unsupported GateLog schema change/,
      );
    assert.deepEqual(tables(host), []);
  } finally {
    host.close();
  }
});

test("drops removes every table under one prefix and nothing else", async () => {
  const host = Sql.open(":memory:");
  try {
    host.transaction("store", "setup", [
      ["CREATE TABLE keep (key TEXT)"],
      ["CREATE TABLE nc_b_mws_gate (id INTEGER)"],
      ["CREATE TABLE nc_a_history (seq INTEGER)"],
      ["CREATE TABLE nc_ab_mws_gate (id INTEGER)"],
    ]);
    await GateLog.scoped(host, "nc_a_").transaction("log", "init", [
      ["CREATE TABLE IF NOT EXISTS mws_root (id INTEGER)"],
      ["CREATE TABLE IF NOT EXISTS mws_template (digest BLOB)"],
    ]);

    const drops = await GateLog.drops(host, "nc_a_");
    assert.deepEqual(drops.map(([query]) => query).sort(), [
      "DROP TABLE IF EXISTS nc_a_history",
      "DROP TABLE IF EXISTS nc_a_mws_root",
      "DROP TABLE IF EXISTS nc_a_mws_template",
    ]);
    host.transaction("store", "remove", drops);
    assert.deepEqual(tables(host), ["keep", "nc_ab_mws_gate", "nc_b_mws_gate"]);
    assert.deepEqual(await GateLog.drops(host, "nc_a_"), []);
  } finally {
    host.close();
  }
});

test("a prefix outside identifier characters is refused", async () => {
  const host = Sql.open(":memory:");
  try {
    for (const prefix of ["", "nc-a_", "nc_*", "nc a"])
      assert.throws(() => GateLog.scoped(host, prefix), /GateLog prefix/);
    await assert.rejects(GateLog.drops(host, "nc_*"), /GateLog prefix/);
  } finally {
    host.close();
  }
});
