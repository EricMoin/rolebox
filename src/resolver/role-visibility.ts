// Compatibility re-export: the implementation lives in utils so the reference
// search tool can share role visibility without depending on the resolver.
export { findRoleAgent, visibleRolesForAgent } from "../utils/role-visibility.ts";
