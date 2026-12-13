/**
 * Reserved tool-name guard for the DSH tools surface.
 *
 * @module
 */

/**
 * The tool name dsh reserves unconditionally for its PTC (programmatic tool
 * calling) / code-mode presentation transport — dsh `RUN_CODE_NAME`
 * (`packages/core/tools/src/ptc.ts:20`, 0.1.5-rc.1). A rolebox tool can never
 * take this name: `ctx.tools.register()` throws on the collision.
 */
export const DSH_RESERVED_RUN_CODE_NAME = "run_code";

/**
 * Thrown by DshToolFactory at compile time when a tool would take the dsh
 * harness-reserved name `run_code`. dsh reserves it unconditionally for the
 * PTC / code-mode presentation transport and `ctx.tools.register()` throws on
 * the collision (dsh 0.1.5-rc.1 `packages/core/tools/src/index.ts:1044-1046`),
 * so registration cannot succeed. The factory refuses BEFORE registration with
 * this clear, named error instead of letting the host throw a bare `Error`
 * mid-registration.
 */
export class DshReservedToolNameError extends Error {
  /** The colliding tool name (the reserved transport name). */
  readonly toolName: string;

  constructor(toolName: string) {
    super(
      `dsh reserves the tool name "${toolName}" for its PTC/code-mode presentation transport; ` +
        `rolebox cannot compile or register a tool under it — ctx.tools.register() rejects the ` +
        `reserved name (dsh packages/core/tools/src/index.ts:1044-1046). Rename the rolebox tool.`,
    );
    this.name = "DshReservedToolNameError";
    this.toolName = toolName;
  }
}
