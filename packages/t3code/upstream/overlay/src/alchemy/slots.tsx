/** The places in T3's UI where a product's components render. */

import { Component, Suspense, type ReactNode } from "react";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { SidebarInset } from "../components/ui/sidebar";
import { cn } from "../lib/utils";
import { alchemy } from "./runtime";

/** Keeps a crash in a product's component, or its wait for code or data, inside the slot it was drawn in. */
export class SlotBoundary extends Component<
  { readonly name: string; readonly compact?: boolean; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    console.error(`${alchemy.app?.name}: "${this.props.name}" crashed.`, error);
  }

  override render() {
    if (!this.state.failed) return <Suspense fallback={null}>{this.props.children}</Suspense>;
    const message = `"${this.props.name}" stopped working. Reload to try again.`;
    return (
      <p
        role="alert"
        title={message}
        className={cn("text-xs text-muted-foreground", this.props.compact ? "truncate" : "p-3")}
      >
        {message}
      </p>
    );
  }
}

function SidebarSlot({ placement }: { readonly placement: "top" | "bottom" }) {
  const sections = alchemy.contributions.sidebar.filter((s) => s.placement === placement);
  const failed = placement === "top" && alchemy.loadError !== null;
  if (sections.length === 0 && !failed) return null;
  return (
    <div data-alchemy-sidebar={placement} className="max-h-[50%] shrink-0 overflow-y-auto">
      {failed ? (
        <p role="alert" className="p-3 text-xs text-muted-foreground">
          {`${alchemy.app?.name}'s own screens failed to load. Reload to try again.`}
        </p>
      ) : null}
      {sections.map(({ id, component: Section }) => (
        <SlotBoundary key={id} name={id}>
          <Section />
        </SlotBoundary>
      ))}
    </div>
  );
}

export const AlchemySidebarTop = () => <SidebarSlot placement="top" />;
export const AlchemySidebarBottom = () => <SidebarSlot placement="bottom" />;

const NotFound = ({ path }: { readonly path: string }) => (
  <p className="p-6 text-sm text-muted-foreground">{`There is no page at "${path}".`}</p>
);

export function AlchemyPage({ path }: { readonly path: string }) {
  const [id = "", ...rest] = path.split("/");
  const page = alchemy.contributions.pages.find((p) => p.id === id);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      {page ? (
        <SlotBoundary key={id} name={id}>
          <page.component path={rest.join("/")} />
        </SlotBoundary>
      ) : (
        <NotFound path={path} />
      )}
    </SidebarInset>
  );
}

export function AlchemySettingsPage({ path }: { readonly path: string }) {
  const page = alchemy.contributions.settings.find((p) => p.id === path);
  return (
    <SettingsPageContainer>
      {page ? (
        <SlotBoundary key={path} name={page.label}>
          <page.component />
        </SlotBoundary>
      ) : (
        <NotFound path={path} />
      )}
    </SettingsPageContainer>
  );
}
