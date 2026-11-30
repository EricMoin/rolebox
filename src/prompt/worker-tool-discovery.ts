/** Some hosts can also invoke a described tool through the discovery broker. */
export function workerToolInvocationGuidance(route?: "native" | "call"): string {
  return route === "call"
    ? 'Call the native tool when its schema is visible for this step. Otherwise use graph_worker_tools(action="call", name=..., arguments=...).'
    : "Then call its native tool only after describe has exposed the schema.";
}
