/** T3's own controls behind the props `protocol.ts` promises. */

import type { MouseEvent } from "react";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { Switch } from "../components/ui/switch";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import type { Components } from "./protocol";

export const components: Components = {
  Button: ({ onClick, ...props }) => (
    <Button type="button" {...props} onClick={onClick && ((_event: MouseEvent) => onClick())} />
  ),
  Input: ({ onValueChange, ...props }) => (
    <Input {...props} onChange={(event) => onValueChange(event.currentTarget.value)} />
  ),
  Switch: ({ onCheckedChange, ...props }) => (
    <Switch {...props} onCheckedChange={(checked) => onCheckedChange(checked)} />
  ),
  Page: ({ title, actions, children }) => (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
        {actions}
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer>{children}</WorkspacePageContainer>
      </div>
    </div>
  ),
  SettingsSection: ({ title, description, children }) => (
    <SettingsSection title={title} description={description}>
      {children}
    </SettingsSection>
  ),
  SettingsRow: ({ title, description, control }) => (
    <SettingsRow title={title} description={description} control={control} />
  ),
  SidebarSection: ({ title, children }) => (
    <SidebarGroup>
      {title === undefined ? null : (
        <h2 className="px-[var(--sidebar-row-content-inset)] pb-1 text-xs font-medium text-sidebar-muted-foreground">
          {title}
        </h2>
      )}
      <SidebarMenu>{children}</SidebarMenu>
    </SidebarGroup>
  ),
  SidebarItem: function SidebarItem({ icon, badge, active = false, onClick, children }) {
    const { isMobile, setOpenMobile } = useSidebarMobile();
    return (
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={active}
          aria-current={active ? "page" : undefined}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            onClick();
          }}
        >
          {icon}
          <span className="min-w-0 flex-1 truncate">{children}</span>
          {badge === undefined ? null : (
            <span className="shrink-0 text-xs text-sidebar-muted-foreground">{badge}</span>
          )}
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  },
};
