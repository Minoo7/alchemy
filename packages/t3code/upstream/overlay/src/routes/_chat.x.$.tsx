import { createFileRoute } from "@tanstack/react-router";
import { AlchemyPage } from "../alchemy/slots";

export const Route = createFileRoute("/_chat/x/$")({
  component: function AlchemyPageRoute() {
    return <AlchemyPage path={Route.useParams()._splat ?? ""} />;
  },
});
