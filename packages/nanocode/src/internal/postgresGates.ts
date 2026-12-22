import type { Contracts } from "nanocode-ts";
import type { Gates } from "nanocode-ts/postgres";

// The table names Alchemy has always stored native Nanocode gates under.
const tables = "alchemy_nc_";

export async function postgresStorage(sql: Contracts.SqlHost, entity = "") {
  if (entity && !/^[0-9a-f]{64}$/.test(entity)) throw new Error("Invalid entity hash");
  const prefix = entity ? entity + ":" : "";
  const { Gates: native } = await import("nanocode-ts/postgres");
  await native.initialize(sql, { tables });
  const gates = (host: Contracts.SqlHost) => native.make(host, { tables, namespace: prefix });
  return {
    sql: { ...sql, dialect: "postgres" as const },
    gates: gates(sql),
    harness: () => postgresHarness(sql, prefix, gates),
  };
}

// A harness owns its metadata and all session logs together. Lock the owner
// row through commit so a takeover cannot race an old checkpoint or deletion.
async function postgresHarness(
  sql: Contracts.SqlHost,
  prefix: string,
  gates: (host: Contracts.SqlHost) => Gates.Gates,
) {
  const owner = crypto.randomUUID();
  await sql.transaction(
    "store",
    "claim",
    [
      [
        "CREATE TABLE IF NOT EXISTS alchemy_nc_owners (entity TEXT PRIMARY KEY, owner TEXT NOT NULL)",
      ],
      ["CREATE TABLE IF NOT EXISTS alchemy_nanocode (key TEXT PRIMARY KEY, value TEXT NOT NULL)"],
      [
        "CREATE TABLE IF NOT EXISTS alchemy_nc_history (session TEXT NOT NULL, seq BIGINT NOT NULL, item TEXT NOT NULL, PRIMARY KEY(session,seq))",
      ],
      [
        "CREATE TABLE IF NOT EXISTS alchemy_nc_calls (session TEXT NOT NULL, id TEXT NOT NULL, turn TEXT, name TEXT, context TEXT, receipt TEXT, PRIMARY KEY(session,id))",
      ],
      [
        "CREATE TABLE IF NOT EXISTS alchemy_nc_inbox (session TEXT NOT NULL, rowid BIGSERIAL, id TEXT NOT NULL, prompt TEXT, model TEXT, images TEXT, files TEXT, PRIMARY KEY(session,id))",
      ],
      [
        "CREATE TABLE IF NOT EXISTS alchemy_nc_traces (session TEXT NOT NULL, seq BIGSERIAL, turn TEXT NOT NULL, at BIGINT NOT NULL, ended INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY(session,seq))",
      ],
      ["ALTER TABLE alchemy_nc_inbox ADD COLUMN IF NOT EXISTS images TEXT"],
      ["ALTER TABLE alchemy_nc_inbox ADD COLUMN IF NOT EXISTS files TEXT"],
      [
        "INSERT INTO alchemy_nc_owners VALUES ($1,$2) ON CONFLICT(entity) DO UPDATE SET owner=excluded.owner",
        prefix,
        owner,
      ],
    ],
    "schema",
  );
  const check: Contracts.Statement = [
    `DO $$ BEGIN
    PERFORM 1 FROM alchemy_nc_owners WHERE entity='${prefix}' AND owner='${owner}' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Stale Nanocode harness writer'; END IF;
  END $$`,
  ];
  const owned: Contracts.SqlHost = {
    ...sql,
    dialect: "postgres",
    sole_writer: true,
    async transaction(kind, operation, statements, access, reach) {
      if (access === "read") return sql.transaction(kind, operation, statements, access, reach);
      const results = await sql.transaction(kind, operation, [check, ...statements], access, reach);
      return results.slice(1);
    },
  };
  return { sql: owned, gates: gates(owned), prefix };
}
