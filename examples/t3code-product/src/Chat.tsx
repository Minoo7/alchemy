import * as UI from "@alchemy.run/t3code/UI";
import * as Effect from "effect/Effect";
import { Desk } from "./Desk.ts";

export const askForUpdate = (thread: UI.ThreadRef) =>
  Effect.flatMap(UI.Client, (t3) =>
    t3.sendMessage(thread, "Where are you with this? Two sentences."),
  );

/** Beside a chat: what its agent last reported, and a way to ask for more. */
export const Report = Effect.gen(function* () {
  const desk = yield* Desk;
  return function Report({ thread, draft }: UI.ChatProps) {
    const reports = UI.useStream(desk.reports);
    const ask = UI.useAction(() => askForUpdate(thread));
    return (
      <div className="foreman-report">
        <p>{reports?.[thread.threadId]?.text ?? "The agent hasn't reported anything yet."}</p>
        <UI.Button
          size="sm"
          variant="outline"
          disabled={draft || ask.pending}
          onClick={() => ask.run()}
        >
          Ask for an update
        </UI.Button>
        {ask.error && (
          <p role="alert" className="foreman-alert">
            {ask.error.message}
          </p>
        )}
      </div>
    );
  };
});

export function ReportButton({ thread }: UI.ChatProps) {
  const open = UI.useAction(() =>
    Effect.flatMap(UI.Client, (t3) => t3.openPanel(thread, "report")),
  );
  return (
    <UI.Button size="sm" variant="ghost" onClick={() => open.run()}>
      Report
    </UI.Button>
  );
}
