import { createFileRoute } from "@tanstack/react-router";
import { AlchemySettingsPage } from "../alchemy/slots";

export const Route = createFileRoute("/_chat/settings/x/$")({
  component: function AlchemySettingsRoute() {
    return <AlchemySettingsPage path={Route.useParams()._splat ?? ""} />;
  },
});
