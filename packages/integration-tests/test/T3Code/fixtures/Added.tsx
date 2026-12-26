import * as UI from "@alchemy.run/t3code/UI";
import * as Effect from "effect/Effect";
import { useState } from "react";

/** The first UI of an app that was stock T3 Code until now. */
function Added() {
  const { projects, connections } = UI.useSnapshot();
  const draft = UI.useAction((project: UI.Project) =>
    Effect.flatMap(UI.Client, (t3) => t3.newThread(project, { prompt: "Drafted by the product" })),
  );
  const [asked, setAsked] = useState(false);
  const reconnect = UI.useAction(() =>
    Effect.flatMap(UI.Client, (t3) => t3.reconnect()).pipe(
      Effect.andThen(Effect.sync(() => setAsked(true))),
    ),
  );
  return (
    <UI.Page title="Added later">
      {projects.map((project) => (
        <UI.Button key={project.key} onClick={() => draft.run(project)}>
          Draft in {project.title}
        </UI.Button>
      ))}
      <UI.Button onClick={() => reconnect.run()}>Reconnect</UI.Button>
      <p>Connection: {connections.map(({ phase }) => phase).join()}</p>
      {asked && <p>Asked to reconnect</p>}
    </UI.Page>
  );
}

function Broken(): never {
  throw new Error("Broken on purpose");
}

export default UI.make({
  settings: [UI.settingsPage("added", { label: "Added settings", icon: Broken }, Broken)],
  pages: [UI.page("added", Added), UI.page("broken", Broken)],
});
