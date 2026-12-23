/** The product's commands, among T3's own in the command palette. */

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../components/CommandPalette.logic";
import { AlchemyIcon } from "./brand";
import { IconBoundary } from "./icons";
import { alchemy } from "./runtime";

/** Built once, because T3 draws a row again when its item is another object. */
export const alchemyCommands: ReadonlyArray<CommandPaletteActionItem> =
  alchemy.contributions.commands.map(({ id, label, keywords, icon, run }) => ({
    kind: "action",
    value: `x:${id}`,
    title: label,
    searchTerms: [label, ...keywords],
    icon: (
      <IconBoundary
        name={label}
        icon={icon ?? AlchemyIcon}
        fallback={AlchemyIcon}
        own={{ className: ITEM_ICON_CLASS }}
      />
    ),
    run,
  }));
