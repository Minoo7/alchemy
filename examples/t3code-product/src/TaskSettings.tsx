import * as UI from "@alchemy.run/t3code/UI";
import * as Effect from "effect/Effect";
import { useState } from "react";
import { defaults, type PreferencesChange } from "./Api.ts";
import { Desk } from "./Desk.ts";

export const TaskSettings = Effect.gen(function* () {
  const desk = yield* Desk;
  return function TaskSettings() {
    const saved = UI.useStream(desk.preferences) ?? defaults;
    const [draft, setDraft] = useState<string>();
    const save = UI.useAction((change: PreferencesChange) => desk.change(change));
    const instructions = draft ?? saved.instructions;
    return (
      <UI.SettingsSection title="Tasks">
        <UI.SettingsRow
          title="Standing instructions"
          description="Put in front of every task you start from a board."
          control={
            <form
              className="foreman-task foreman-setting"
              onSubmit={(event) => {
                event.preventDefault();
                save.run({ instructions });
              }}
            >
              <UI.Input
                aria-label="Standing instructions"
                value={instructions}
                onValueChange={setDraft}
              />
              <UI.Button
                type="submit"
                size="sm"
                disabled={save.pending || instructions === saved.instructions}
              >
                Save
              </UI.Button>
            </form>
          }
        />
        <UI.SettingsRow
          title="Show finished work"
          description="List chats whose agent is done on the boards."
          control={
            <UI.Switch
              aria-label="Show finished work"
              checked={saved.showDone}
              onCheckedChange={(showDone) => save.run({ showDone })}
            />
          }
        />
        {save.error && (
          <p role="alert" className="foreman-alert">
            Couldn't save: {save.error.message}
          </p>
        )}
      </UI.SettingsSection>
    );
  };
});
