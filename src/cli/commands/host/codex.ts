import { defineCommand } from "citty";
import { withSubcommandDispatch } from "../../command-dispatch.ts";

function loadDesktopCommand() {
  return import("./codex/desktop.ts").then((m) => m.default);
}

export default withSubcommandDispatch(defineCommand({
  meta: { name: "codex", description: "Manage Codex host connections" },
  subCommands: {
    desktop: loadDesktopCommand,
  },
}));
