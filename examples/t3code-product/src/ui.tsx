import * as UI from "@alchemy.run/t3code/UI";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { Board, BoardNavigation } from "./Board.tsx";
import { askForUpdate, Report, ReportButton } from "./Chat.tsx";
import { Desk } from "./Desk.ts";
import { TaskSettings } from "./TaskSettings.tsx";

class NoOpenChat extends Data.TaggedError("NoOpenChat")<{ readonly message: string }> {}

export default UI.make({
  layer: Desk.layer,
  sidebar: [UI.sidebarSection("boards", { placement: "top" }, BoardNavigation)],
  pages: [UI.page("board", Board)],
  chat: [
    UI.chatHeader("report", ReportButton),
    UI.chatPanel("report", { label: "Report" }, Report),
  ],
  commands: [
    UI.command("board", {
      label: "Open the board",
      keywords: ["all work", "tasks"],
      run: Effect.flatMap(UI.Client, (t3) => t3.navigate(UI.pagePath("board"))),
    }),
    UI.command("ask-for-update", {
      label: "Ask for an update",
      run: Effect.gen(function* () {
        const { activeThread } = yield* (yield* UI.Client).snapshot;
        if (!activeThread) return yield* new NoOpenChat({ message: "Open a chat first." });
        yield* askForUpdate(activeThread);
      }),
    }),
  ],
  settings: [
    UI.settingsPage("tasks", { label: "Tasks", keywords: ["instructions", "board"] }, TaskSettings),
  ],
});
