/** The product's colors, where T3 Code's own server has none of them. */

import type { EnvironmentTheme } from "@t3tools/contracts";
import { alchemy } from "./runtime";

/**
 * T3 takes the themes to offer from one server. In a browser that is the
 * product's, which publishes this one. In the desktop app it is the app's own.
 */
export const withAlchemyTheme = (
  published: ReadonlyArray<EnvironmentTheme>,
): ReadonlyArray<EnvironmentTheme> => {
  const theme = window.desktopBridge && alchemy.app?.theme;
  if (!theme || published.some(({ id }) => id === theme.id)) return published;
  return [theme, ...published];
};
