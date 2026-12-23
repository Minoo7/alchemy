/** The product's places inside a chat: its title bar, and tabs in the panel beside it. */

import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useClosedViewStore } from "../closedViewStore";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
  type ThreadRightPanelState,
} from "../rightPanelStore";
import type { ChatPanelContribution, ChatProps } from "./protocol";
import { alchemy } from "./runtime";
import { SlotBoundary } from "./slots";

interface ChatSlotProps {
  readonly thread: ScopedThreadRef;
  readonly projectId: ProjectId | null;
  readonly draft: boolean;
}

const chatProps = ({ thread, projectId, draft }: ChatSlotProps): ChatProps => ({
  thread,
  project: projectId === null ? null : { environmentId: thread.environmentId, projectId },
  draft,
});

export function AlchemyChatHeader(props: ChatSlotProps) {
  const { chatHeaders } = alchemy.contributions;
  if (chatHeaders.length === 0) return null;
  return (
    <div
      data-alchemy-chat-header
      className="flex max-w-[45%] shrink-0 items-center gap-1 overflow-clip text-xs [overflow-clip-margin:2px]"
      // A right click in the title bar opens T3's menu for the chat.
      onContextMenu={(event) => event.stopPropagation()}
    >
      {chatHeaders.map(({ id, component: Header }) => (
        <SlotBoundary key={`${scopedThreadKey(props.thread)} ${id}`} name={id} compact>
          <Header {...chatProps(props)} />
        </SlotBoundary>
      ))}
    </div>
  );
}

/**
 * A product's tab is a workflow run to T3, which shows those on another page. It
 * draws the title of one in a chat and nothing below it. Every switch over the
 * kinds of tabs would need an edit for a kind of our own.
 */
const PREFIX = "workflow-run:alchemy:";

export const isAlchemyPanel = (surface: RightPanelSurface): boolean =>
  surface.id.startsWith(PREFIX);

export function AlchemyChatPanel({
  surface,
  ...props
}: ChatSlotProps & { readonly surface: RightPanelSurface }) {
  const panel = alchemy.contributions.chatPanels.find(({ id }) => surface.id === PREFIX + id);
  if (!panel) return null;
  return (
    <div data-alchemy-chat-panel className="min-h-0 flex-1 overflow-y-auto">
      <SlotBoundary key={`${scopedThreadKey(props.thread)} ${panel.id}`} name={panel.label}>
        <panel.component {...chatProps(props)} />
      </SlotBoundary>
    </div>
  );
}

export function openAlchemyPanel(ref: ScopedThreadRef, { id, label }: ChatPanelContribution): void {
  const surface = {
    id: `${PREFIX}${id}`,
    kind: "workflow-run",
    environmentId: ref.environmentId,
    runId: id,
    title: label,
  } as const;
  // T3's own `openWorkflowRun` closes the other tabs.
  useRightPanelStore.setState(({ byThreadKey }) => {
    const host = rightPanelHostRef(ref);
    const panel = selectThreadRightPanelState(byThreadKey, host);
    if (panel.surfaces.some((open) => open.id === surface.id)) return {};
    const surfaces = [...panel.surfaces, surface];
    return { byThreadKey: { ...byThreadKey, [scopedThreadKey(host)]: { ...panel, surfaces } } };
  });
  useRightPanelStore.getState().activateSurface(ref, surface.id);
}

const withoutPanels = (panel: ThreadRightPanelState): ThreadRightPanelState => {
  const surfaces = panel.surfaces.filter((surface) => !isAlchemyPanel(surface));
  if (surfaces.length === panel.surfaces.length) return panel;
  const active = surfaces.find(({ id }) => id === panel.activeSurfaceId) ?? surfaces[0];
  return {
    ...panel,
    surfaces,
    isOpen: panel.isOpen && active !== undefined,
    activeSurfaceId: active?.id ?? null,
  };
};

/** Keeps the product's tabs out of storage, which stock T3 Code may read in the same browser. */
export function forgetAlchemyPanels(): void {
  const { partialize } = useRightPanelStore.persist.getOptions();
  if (!partialize) throw new Error("T3 no longer selects what it stores of its panels");
  useRightPanelStore.persist.setOptions({
    partialize: (state) =>
      partialize({
        ...state,
        byThreadKey: Object.fromEntries(
          Object.entries(state.byThreadKey).map(([key, panel]) => [key, withoutPanels(panel)]),
        ),
      }),
  });
  // T3 would look for a workflow run to reopen.
  useClosedViewStore.subscribe(({ entries }) => {
    const kept = entries.filter(
      (view) => view.kind !== "panel-tab" || !isAlchemyPanel(view.surface),
    );
    if (kept.length < entries.length) useClosedViewStore.setState({ entries: kept });
  });
}
