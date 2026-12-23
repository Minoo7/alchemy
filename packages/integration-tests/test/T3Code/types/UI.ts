/**
 * What `UI.make` accepts: a slot may use the services of T3 Code's page and of
 * the product's `layer`, and one that needs anything else is a type error.
 */
import * as UI from "@alchemy.run/t3code/UI";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

class Notes extends Context.Service<Notes, { readonly count: number }>()("Notes") {}
class Other extends Context.Service<Other, { readonly count: number }>()("Other") {}
declare const notes: Layer.Layer<Notes, never, UI.Client>;
declare const unmet: Layer.Layer<Notes, never, Other>;

const Component = () => null;
const needsPage = UI.page("client", Effect.as(UI.Client, Component));
const needsNotes = UI.page("notes", Effect.as(Notes, Component));

UI.make({ pages: [needsPage] });
UI.make({ layer: notes, pages: [needsPage, needsNotes] });

// @ts-expect-error nothing provides Notes
UI.make({ pages: [needsNotes] });
// @ts-expect-error the layer provides Notes, not Other
UI.make({ layer: notes, pages: [UI.page("other", Effect.as(Other, Component))] });
// @ts-expect-error the layer itself needs Other
UI.make({ layer: unmet, pages: [needsNotes] });

UI.make({ layer: notes, commands: [UI.command("count", { label: "Count", run: Notes })] });
// @ts-expect-error nothing provides Notes
UI.make({ commands: [UI.command("count", { label: "Count", run: Notes })] });
UI.make({
  layer: notes,
  chat: [
    UI.chatHeader("client", Effect.as(UI.Client, Component)),
    UI.chatPanel("notes", { label: "Notes" }, Effect.as(Notes, Component)),
  ],
});
// @ts-expect-error nothing provides Notes
UI.make({ chat: [UI.chatHeader("notes", Effect.as(Notes, Component))] });
UI.chatHeader("chat", ({ thread, project, draft }) =>
  draft ? thread.threadId : (project?.projectId ?? null),
);

const useNotes = () => {
  // @ts-expect-error an action can use T3 Code's page and nothing else
  UI.useAction(() => Effect.asVoid(Notes));
  return UI.useAction(() => Effect.asVoid(UI.Client));
};
void useNotes;

// @ts-expect-error a page gets its path as a string
UI.page("page", ({ path }: { readonly path: number }) => path);
// @ts-expect-error only T3 Code's own places
UI.sidebarSection("nav", { placement: "left" }, Component);
