import type * as RpcServer from "alchemy/Local/RpcServer";
import { LocalAppProvider } from "./LocalAppProvider.ts";

/** RPC sidecar entry for the local app provider. */
export default LocalAppProvider() satisfies RpcServer.ProviderLayer;
