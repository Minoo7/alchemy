// Off, so a developer's own account never pays for a test.
const off = (driver: string) => ({ driver, enabled: false, config: {} });

/** T3 Code's settings with `agent.mjs`, which is at `agent`, as the only agent. */
export const echoSettings = (agent: string) => ({
  enableProviderUpdateChecks: false,
  textGenerationModelSelection: { instanceId: "echo", model: "echo" },
  providerInstances: {
    codex: off("codex"),
    claudeAgent: off("claudeAgent"),
    echo: {
      driver: "acpRegistry",
      displayName: "Echo agent",
      enabled: true,
      config: { source: "local", commandPath: "node", commandArgs: [agent] },
    },
  },
});
