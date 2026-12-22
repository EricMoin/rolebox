import { defineCommand } from "citty";
import { withSubcommandDispatch } from "../command-dispatch.ts";

function loadCodexCommand() {
  return import("./host/codex.ts").then((m) => m.default);
}

export default withSubcommandDispatch(defineCommand({
  meta: { name: "host", description: "Manage harness host connections and IPC adapters" },
  subCommands: {
    codex: loadCodexCommand,
  },
}));
