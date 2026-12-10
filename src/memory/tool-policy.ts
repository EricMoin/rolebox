import { roleToolGranted } from "../utils/tool-grant.ts";

export const MEMORY_TOOL_NAMES = ["memory_recall", "memory_read", "memory_list", "memory_write", "memory_update"] as const;

export function memoryToolEnabled(name: string, tools?: Record<string, boolean>): boolean {
  return roleToolGranted(tools, name);
}
