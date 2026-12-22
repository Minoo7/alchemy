import type { EngineValues } from "@alchemy.run/ai/Harness";
import type { SessionEntry, SessionItem } from "@alchemy.run/ai/Session";
import { threadStateKey } from "@alchemy.run/ai/ThreadState";
import * as Effect from "effect/Effect";
import { GateLog, type Contracts } from "nanocode-ts";
import type { Gates } from "nanocode-ts/postgres";
import { storageError as failure } from "../Errors.ts";

export function store(sql: Contracts.SqlHost, entity = "", gates?: Gates.Gates) {
  const postgres = sql.dialect === "postgres";
  const run = async (...statements: Contracts.Statement[]) => {
    if (!sql.sole_writer)
      throw new Error("Nanocode.HarnessLive requires exclusive database ownership");
    if (postgres)
      return sql.transaction(
        "store",
        "alchemy",
        statements,
        statements.length === 1 && statements[0]![0].startsWith("SELECT ") ? "read" : undefined,
      );
    return sql.transaction("store", "alchemy", [
      ["CREATE TABLE IF NOT EXISTS alchemy_nanocode (key TEXT PRIMARY KEY, value TEXT NOT NULL)"],
      ...statements,
    ]);
  };
  const write = (statement: Contracts.Statement) =>
    Effect.asVoid(Effect.tryPromise({ try: () => run(statement), catch: failure }));
  const values: EngineValues = {
    get: (key) =>
      Effect.tryPromise({
        try: async () => {
          const rows = (
            await run(["SELECT value FROM alchemy_nanocode WHERE key = ?", entity + key])
          ).at(-1);
          const value = rows?.[0]?.[0];
          return typeof value === "string" ? value : undefined;
        },
        catch: failure,
      }),
    put: (key, value) =>
      write([
        "INSERT INTO alchemy_nanocode VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        entity + key,
        value,
      ]),
    delete: (key) => write(["DELETE FROM alchemy_nanocode WHERE key = ?", entity + key]),
  };
  // On SQLite, session tables share the GateLog prefix, so GateLog.drops deletes them with it.
  const tables = (id: string) => {
    const hex = id.replaceAll("-", "");
    if (!/^[a-f0-9]{32}$/.test(hex)) throw new Error("Invalid Nanocode session id");
    const prefix = "nc_" + hex + "_";
    const session = entity + id;
    function rows(suffix: string, schema: string) {
      const table = postgres ? "alchemy_nc_" + suffix : prefix + suffix;
      const init: Contracts.Statement[] = postgres
        ? []
        : [["CREATE TABLE IF NOT EXISTS " + table + " (" + schema + ")"]];
      const where = (
        query: string,
        condition = "",
        ...args: Contracts.SqlValue[]
      ): Contracts.Statement => {
        const clauses = [...(postgres ? ["session=?"] : []), ...(condition ? [condition] : [])];
        return [
          query + table + (clauses.length ? " WHERE " + clauses.join(" AND ") : ""),
          ...(postgres ? [session] : []),
          ...args,
        ];
      };
      return {
        init,
        select: (
          columns: string,
          condition = "",
          tail = "",
          ...args: Contracts.SqlValue[]
        ): Contracts.Statement => {
          const statement = where("SELECT " + columns + " FROM ", condition, ...args);
          statement[0] += tail;
          return statement;
        },
        remove: (condition = "", ...args: Contracts.SqlValue[]) =>
          where("DELETE FROM ", condition, ...args),
        update: (column: string, value: string | null, id: string): Contracts.Statement => [
          "UPDATE " +
            table +
            " SET " +
            column +
            "=? WHERE id=?" +
            (postgres ? " AND session=?" : ""),
          value,
          id,
          ...(postgres ? [session] : []),
        ],
        insert: (
          columns: string,
          conflict: string,
          ...args: Contracts.SqlValue[]
        ): Contracts.Statement => {
          const params = postgres ? [session, ...args] : args;
          return [
            "INSERT INTO " +
              table +
              " (" +
              (postgres ? "session," : "") +
              columns +
              ") VALUES (" +
              params.map(() => "?").join(",") +
              ")" +
              conflict,
            ...params,
          ];
        },
        execute: async (operation: string, statement: Contracts.Statement) =>
          (
            await sql.transaction(
              "store",
              operation,
              [...init, statement],
              postgres && statement[0].startsWith("SELECT ") ? "read" : undefined,
            )
          ).at(-1)!,
      };
    }
    const historyRows = rows("history", "seq INTEGER PRIMARY KEY, item TEXT NOT NULL");
    const messages = rows(
      "inbox",
      "id TEXT UNIQUE, prompt TEXT, model TEXT, images TEXT, files TEXT",
    );
    const parts = rows("inbox_media", "id TEXT, part INTEGER, data TEXT, PRIMARY KEY(id,part)");
    const limited = !postgres && sql.value_limit !== undefined;
    const clearMessage = (id: string) => [
      messages.remove("id=?", id),
      ...(limited ? [parts.remove("id=?", id)] : []),
    ];
    const receipts = rows(
      "calls",
      "id TEXT PRIMARY KEY, turn TEXT, name TEXT, context TEXT, receipt TEXT",
    );
    const traced = rows(
      "traces",
      "seq INTEGER PRIMARY KEY, turn TEXT, at INTEGER, ended INTEGER, entry TEXT",
    );
    return {
      host: postgres ? sql : GateLog.scoped(sql, prefix),
      history: history(),
      inbox: inbox(),
      calls: calls(),
      traces: traces(),
      remove: async (key: string) => {
        if (postgres && !gates) throw new Error("PostgreSQL session deletion requires a GateLog");
        const drops: Contracts.Statement[] = postgres
          ? [
              historyRows.remove(),
              messages.remove(),
              receipts.remove(),
              traced.remove(),
              ...gates!.remove(id),
            ]
          : await GateLog.drops(sql, prefix);
        const name = key.slice("session:".length);
        await run(...drops, [
          "DELETE FROM alchemy_nanocode WHERE key IN (?,?,?)",
          entity + key,
          entity + "as:" + name,
          entity + threadStateKey(name),
        ]);
      },
    };
    function history() {
      return {
        // A turn and its checkpoint commit together. GateLog offsets can change after reopening.
        commit: async (
          entries: SessionEntry[],
          key: string,
          checkpoint: string,
          turn?: string,
          recover = false,
        ) => {
          const statements: Contracts.Statement[] = [
            ...historyRows.init,
            ...(entries[0]?.seq === 1 || turn === undefined ? [historyRows.remove()] : []),
            ...entries.map(({ seq, item }) =>
              historyRows.insert("seq,item", "", seq, JSON.stringify(item)),
            ),
            ["UPDATE alchemy_nanocode SET value=? WHERE key=?", checkpoint, entity + key],
          ];
          if (turn !== undefined) statements.push(...clearMessage(turn));
          if (recover && turn !== undefined)
            statements.push(receipts.remove("turn=? AND receipt IS NULL", turn));
          await sql.transaction("store", "checkpoint", statements);
        },
        page: async (
          after: number | undefined,
          limit: number,
          desc: boolean,
        ): Promise<SessionEntry[]> => {
          const [rows] = await sql.transaction(
            "store",
            "history",
            [
              historyRows.select(
                "seq,item",
                desc ? "seq < ?" : "seq > ?",
                desc ? " ORDER BY seq DESC LIMIT ?" : " ORDER BY seq ASC LIMIT ?",
                after ?? (desc ? Number.MAX_SAFE_INTEGER : 0),
                limit,
              ),
            ],
            "read",
          );
          return rows!.map(([seq, item]) => ({
            seq: Number(seq),
            item: JSON.parse(item as string) as SessionItem,
          }));
        },
      };
    }
    function calls() {
      const execute = (statement: Contracts.Statement) => receipts.execute("calls", statement);
      return {
        begin: async (turn: string, name: string, context: Contracts.ToolCallContext) => {
          const inserted = await execute(
            receipts.insert(
              "id,turn,name,context",
              " ON CONFLICT DO NOTHING RETURNING id",
              context.call_id,
              turn,
              name,
              JSON.stringify(context),
            ),
          );
          if (inserted.length) return true;
          const matching = await execute(
            receipts.select(
              "context",
              "id=? AND turn=? AND name=?",
              "",
              context.call_id,
              turn,
              name,
            ),
          );
          if (!matching.length) throw new Error("Nanocode reused a tool call ID");
          if (matching[0]![0] === null) throw new Error("Tool already failed");
          return false;
        },
        // Keep the ID reserved until the turn commits, but never reconcile a returned error.
        failed: (id: string) => execute(receipts.update("context", null, id)),
        receipt: (id: string, result: string) => execute(receipts.update("receipt", result, id)),
        list: async () =>
          (await execute(receipts.select("name, context, receipt", "context IS NOT NULL"))).map(
            ([name, context, receipt]) => ({
              name: name as string,
              context: JSON.parse(context as string) as Contracts.ToolCallContext,
              receipt: typeof receipt === "string" ? receipt : undefined,
            }),
          ),
      };
    }
    function traces() {
      // Reads and removals leave a deleted session's table absent.
      const execute = async (statement: Contracts.Statement) =>
        (await sql.transaction("store", "traces", [statement])).at(-1)!;
      const insert = (turn: string, at: number, ended: number, entry: string) =>
        traced.insert("turn,at,ended,entry", "", turn, at, ended, entry);
      return {
        append: async (turn: string, entries: readonly { at: number; entry: string }[]) =>
          sql.transaction("store", "traces", [
            ...traced.init,
            ...entries.map(({ at, entry }) => insert(turn, at, 0, entry)),
          ]),
        // A turn finished again after a crash has one end.
        end: async (turn: string, at: number, entry: string) =>
          sql.transaction("store", "traces", [
            ...traced.init,
            traced.remove("turn=? AND ended=1", turn),
            insert(turn, at, 1, entry),
          ]),
        ended: async () => {
          const exists =
            postgres ||
            (await execute(["SELECT 1 FROM sqlite_master WHERE name=?", prefix + "traces"])).length;
          if (!exists) return [];
          const rows = await execute(traced.select("turn,at", "ended=1", " ORDER BY seq"));
          return rows.map(([turn, at]) => ({ turn: turn as string, at: Number(at) }));
        },
        page: async (turn: string, after: number, limit: number) =>
          (
            await execute(
              traced.select(
                "seq,at,entry",
                "turn=? AND seq>?",
                " ORDER BY seq LIMIT ?",
                turn,
                after,
                limit,
              ),
            )
          ).map(([seq, at, entry]) => ({
            seq: Number(seq),
            at: Number(at),
            entry: entry as string,
          })),
        clear: (turn: string) => execute(traced.remove("turn=?", turn)),
      };
    }
    function inbox() {
      const execute = (statement: Contracts.Statement) => messages.execute("inbox", statement);
      return {
        pending: async () => (await execute(messages.select("1", "", " LIMIT 1"))).length > 0,
        add: async (
          request: string,
          text: string,
          model?: string,
          images?: string[],
          files?: Contracts.PromptFile[],
        ) => {
          const insert = (pictures: string | null, documents: string | null) =>
            messages.insert(
              "id,prompt,model,images,files",
              " ON CONFLICT DO NOTHING",
              request,
              text,
              model ?? null,
              pictures,
              documents,
            );
          if (!limited || !files?.length)
            return execute(
              insert(images ? JSON.stringify(images) : null, files ? JSON.stringify(files) : null),
            );

          // Base64 and sanitized filenames are ASCII. Leave half the binding limit for the key.
          const size = Math.floor(sql.value_limit! / 2);
          if (!size) throw new Error("SQL value limit cannot hold an attachment");
          const media = JSON.stringify({ images, files });
          const statements: Contracts.Statement[] = [
            ...messages.init,
            ...parts.init,
            insert(null, ""),
          ];
          // A duplicate request inserts no row, so changes() stays zero throughout its batch.
          for (let offset = 0; offset < media.length; offset += size)
            statements.push([
              "INSERT INTO " + prefix + "inbox_media SELECT ?,?,? WHERE changes()=1",
              request,
              offset,
              media.slice(offset, offset + size),
            ]);
          return sql.transaction("store", "inbox", statements);
        },
        clear: async (request: string) =>
          sql.transaction("store", "inbox", [...messages.init, ...clearMessage(request)]),
        list: async () => {
          if (!postgres) {
            const columns = await execute(["PRAGMA table_info(" + prefix + "inbox)"]);
            for (const column of ["images", "files"])
              if (!columns.some((existing) => existing[1] === column))
                await execute(["ALTER TABLE " + prefix + "inbox ADD COLUMN " + column + " TEXT"]);
          }
          if (limited) await sql.transaction("store", "inbox", parts.init);
          const pending = await execute(
            messages.select("id,prompt,model,images,files", "", " ORDER BY rowid"),
          );
          return Promise.all(
            pending.map(async ([id, text, model, images, files]) => {
              const media: { images?: string[]; files?: Contracts.PromptFile[] } =
                files === ""
                  ? JSON.parse(
                      (await execute(parts.select("data", "id=?", " ORDER BY part", id!)))
                        .map(([data]) => data)
                        .join(""),
                    )
                  : {
                      images: typeof images === "string" ? JSON.parse(images) : undefined,
                      files: typeof files === "string" ? JSON.parse(files) : undefined,
                    };
              return {
                ...media,
                id: id as string,
                text: text as string,
                model: typeof model === "string" ? model : undefined,
              };
            }),
          );
        },
      };
    }
  };
  return { values, tables };
}
