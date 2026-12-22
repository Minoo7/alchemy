import type { TraceData } from "effect/observability/OtlpTracer";

/** The spans of exported batches, with their attributes as a record. */
export const spansOf = (batches: readonly TraceData[]) =>
  batches.flatMap(({ resourceSpans }) =>
    resourceSpans.flatMap(({ scopeSpans }) =>
      scopeSpans.flatMap(({ spans }) =>
        spans.map((span) => ({
          ...span,
          attributes: Object.fromEntries(
            span.attributes.map(({ key, value }) => [
              key,
              value.stringValue ?? value.intValue ?? value.doubleValue ?? value.arrayValue,
            ]),
          ),
        })),
      ),
    ),
  );
