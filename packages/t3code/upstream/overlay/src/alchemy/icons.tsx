/** A product's own icons, which T3 draws in its settings navigation and command palette. */

import { Component, Suspense, type ComponentType } from "react";
import { alchemy, settingsPath } from "./runtime";

type Icon = ComponentType<{ className?: string }>;

/** A crash or a wait here would blank T3's part of the page, so another icon takes its place. */
export class IconBoundary extends Component<
  { readonly name: string; readonly icon: Icon; readonly fallback: Icon; readonly own: object },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    console.error(`${alchemy.app?.name}: the icon of "${this.props.name}" crashed.`, error);
  }

  override render() {
    const { icon: Own, fallback: Fallback, own } = this.props;
    const fallback = <Fallback {...own} />;
    if (this.state.failed) return fallback;
    return (
      <Suspense fallback={fallback}>
        <Own {...own} />
      </Suspense>
    );
  }
}

export const settingsIcons = (fallback: Icon): Record<string, Icon> =>
  Object.fromEntries(
    alchemy.contributions.settings.map(({ id, label, icon }) => [
      settingsPath(id),
      icon
        ? (props) => <IconBoundary name={label} icon={icon} fallback={fallback} own={props} />
        : fallback,
    ]),
  );
