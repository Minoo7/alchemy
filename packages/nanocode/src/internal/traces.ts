import type { EngineValues } from "@alchemy.run/ai/Harness";
import type { Callback } from "alchemy/Callback";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { TraceData } from "effect/observability/OtlpTracer";
import * as Semaphore from "effect/Semaphore";
import type { Contracts } from "nanocode-ts";
import { failure } from "../Runtime.ts";
import type { store } from "./store.ts";
import { entryOf, redactor, textOf, type Entry, type TraceContent } from "./traceEntries.ts";
import { otlp, traceOf, TurnSpans, type TracedSession, type TurnSpan } from "./traceSpans.ts";

/** Trace export of a harness's turns. */
export interface TraceOptions {
  /**
   * Send a batch of a finished turn's OTLP spans. A turn is sent again when
   * this fails, with the same trace and span IDs, for up to a day.
   */
  readonly export: (data: TraceData) => Effect.Effect<unknown, Error, RuntimeContext>;
  /**
   * What the spans say of prompts, replies, tool arguments, tool results and
   * errors. By default nothing. `true` records them as they are. A function
   * returns the text to record, or `undefined` to leave it out. It runs before
   * anything is stored, and on the stored text again before it is exported.
   * @default false
   */
  readonly content?: boolean | ((content: TraceContent) => string | undefined);
  /**
   * Attributes for a session's own model calls, such as the saved prompt its
   * instructions came from. Read once, when the session is first opened,
   * because a session keeps the instructions it was opened with.
   */
  readonly attributes?: (session: {
    readonly name: string;
    readonly id: string;
  }) => Readonly<Record<string, string>>;
}

const pageSize = 64;
/** Characters of one export. The spans' own text is at most four bytes each. */
const batchSize = 2_000_000;
const dayMillis = 86_400_000;

const attempt = <A>(call: () => PromiseLike<A>) => Effect.tryPromise({ try: call, catch: failure });

type Stored = Pick<ReturnType<typeof store>, "tables"> & { readonly values: EngineValues };

const warn = (message: string) => (cause: unknown) => Effect.logWarning(message, cause);

const storedSession = ({ values }: Stored, name: string) =>
  Effect.map(values.get("session:" + name), (stored) =>
    stored ? (JSON.parse(stored) as TracedSession) : undefined,
  );

/** Drops the traces a session has yet to send, for a harness that no longer exports any. */
export const discard = (stored: Stored, name: string) =>
  Effect.gen(function* () {
    const session = yield* storedSession(stored, name);
    if (!session) return;
    const { traces } = stored.tables(session.id);
    for (const { turn } of yield* attempt(traces.ended)) yield* attempt(() => traces.clear(turn));
  }).pipe(Effect.catchCause(warn("Nanocode could not discard traces")));

/**
 * A turn's events are journaled in the session's own database as they are
 * published, then exported once the turn is saved. An export never runs
 * inside the turn, and no failure here reaches it.
 */
export function makeTraces(
  options: TraceOptions,
  stored: Stored,
  run: <A>(effect: Effect.Effect<A, never, RuntimeContext>) => Promise<A>,
) {
  const { tables } = stored;
  const redact = redactor(options.content);
  const writes = new Map<string, Promise<unknown>>();
  const delivering = new Map<string, Semaphore.Semaphore>();
  const waiting = new Set<string>();
  const deliveries = new Set<Promise<void>>();
  let retry: Callback<string> | undefined;

  const send = (data: TraceData) =>
    options
      .export(data)
      .pipe(Effect.timeout("30 seconds"), Effect.withTracerEnabled(false), Effect.asVoid);

  /** Whether the turn was sent. It isn't when its session is deleted meanwhile. */
  const sendTurn = Effect.fnUntraced(function* (
    name: string,
    session: TracedSession,
    turn: string,
  ) {
    const { traceId } = yield* traceOf(session.id, turn);
    const { traces } = tables(session.id);
    const spans = new TurnSpans(session, turn);
    let batch: TurnSpan[] = [];
    let size = 0;
    let after = 0;
    const flush = Effect.gen(function* () {
      if ((yield* storedSession(stored, name))?.id !== session.id) return false;
      yield* send(yield* otlp(traceId, batch));
      batch = [];
      size = 0;
      return true;
    });
    while (true) {
      const page = yield* attempt(() => traces.page(turn, after, pageSize));
      for (const { seq, at, entry } of page) {
        after = seq;
        spans.push(at, redact(JSON.parse(entry) as Entry));
      }
      for (const span of spans.finished) {
        const length = JSON.stringify(span).length;
        if (batch.length && size + length > batchSize && !(yield* flush)) return false;
        batch.push(span);
        size += length;
      }
      spans.finished = [];
      if (page.length < pageSize) break;
    }
    return !batch.length || (yield* flush);
  });

  /**
   * Export the finished turns of a session, then stop retrying when none is
   * left. A backend that doesn't answer ends the delivery, which may be
   * holding the only alarm of a Durable Object.
   */
  const deliver = (name: string): Effect.Effect<void, never, RuntimeContext> =>
    Effect.suspend(() => {
      // The delivery already waiting reads the journal when it starts.
      if (waiting.has(name)) return Effect.void;
      waiting.add(name);
      let lock = delivering.get(name);
      if (!lock) delivering.set(name, (lock = Semaphore.makeUnsafe(1)));
      return Effect.gen(function* () {
        waiting.delete(name);
        const session = yield* storedSession(stored, name);
        if (!session) return yield* retry?.cancel(name) ?? Effect.void;
        const { traces } = tables(session.id);
        for (const { turn, at } of yield* attempt(traces.ended)) {
          let stalled = false;
          // A turn is saved after its journal ends. Until then it may finish again.
          const sent =
            turn !== session.active &&
            (yield* sendTurn(name, session, turn).pipe(
              Effect.catchCause((cause) => {
                stalled = cause.pipe(Cause.squash, Cause.isTimeoutError);
                return Effect.as(warn("Nanocode could not export a trace")(cause), false);
              }),
            ));
          const expired = (yield* Clock.currentTimeMillis) - at > dayMillis;
          if (!sent && expired) yield* Effect.logWarning("Nanocode dropped a trace after a day");
          if (sent || expired) yield* attempt(() => traces.clear(turn));
          if (stalled) return;
        }
        if (!retry || (yield* attempt(traces.ended)).length) return;
        yield* retry.cancel(name);
        // A turn that ended meanwhile scheduled the callback just cancelled.
        if ((yield* attempt(traces.ended)).length) yield* schedule(name);
      }).pipe(Effect.catchCause(warn("Nanocode could not deliver traces")), lock.withPermits(1));
    });

  const schedule = (name: string) =>
    retry?.schedule(name, { every: "1 minute", payload: name }) ?? Effect.void;

  /** Wait for the journal writes already queued, so that none lands after what follows. */
  const settle = (id: string) => Effect.promise(async () => writes.get(id));

  return {
    deliver,
    settle,
    /** Start a delivery beside the caller. */
    start: (name: string) => {
      const work = run(deliver(name)).finally(() => deliveries.delete(work));
      deliveries.add(work);
      return work;
    },
    /** Give started deliveries a moment before the storage closes. The rest are sent on reopening. */
    flush: Effect.promise(() => Promise.all(deliveries)).pipe(
      Effect.interruptible,
      Effect.timeoutOption("3 seconds"),
    ),
    /** Keep retrying deliveries with a durable callback. */
    retryWith: (callback: Callback<string>) => {
      retry = callback;
    },
    /** The attributes to keep with a new session. */
    attributes: (session: { readonly name: string; readonly id: string }) =>
      Effect.try({ try: () => options.attributes?.(session), catch: failure }).pipe(
        Effect.catchCause((cause) =>
          Effect.as(warn("Nanocode could not read trace attributes")(cause), undefined),
        ),
      ),
    /** Journal published events. The SDK publishes from inside a host call, so this never waits. */
    record: (session: TracedSession, events: readonly Contracts.LoggedEvent[], model?: string) => {
      const turn = session.active;
      if (turn === undefined) return;
      const write = async () => {
        const entries = events.flatMap((event) => {
          const entry = entryOf(event, model);
          return entry ? [{ at: event.created_at, entry: JSON.stringify(redact(entry)) }] : [];
        });
        if (entries.length) await tables(session.id).traces.append(turn, entries);
      };
      const next = (writes.get(session.id) ?? Promise.resolve())
        .then(write)
        .catch((cause) => run(warn("Nanocode could not journal a trace")(cause)));
      writes.set(session.id, next);
      void next.then(() => {
        if (writes.get(session.id) === next) writes.delete(session.id);
      });
    },
    /** End a turn's journal, before the turn is saved. */
    end: (
      name: string,
      session: TracedSession,
      report: Contracts.TurnReport,
      { input, output }: { input?: string; output: string },
    ): Effect.Effect<void, never, RuntimeContext> =>
      Effect.gen(function* () {
        const error = report.error as { code?: unknown; message?: unknown } | null | undefined;
        const entry = redact({
          type: "end",
          status: report.status,
          code: typeof error?.code === "string" ? error.code : undefined,
          input,
          output: output || undefined,
          error: textOf(error?.message ?? error),
        });
        yield* settle(session.id);
        const at = yield* Clock.currentTimeMillis;
        yield* attempt(() =>
          tables(session.id).traces.end(report.request_id, at, JSON.stringify(entry)),
        );
        yield* schedule(name);
      }).pipe(Effect.catchCause(warn("Nanocode could not journal a trace"))),
  };
}
