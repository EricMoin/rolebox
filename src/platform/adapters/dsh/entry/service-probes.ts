/**
 * Optional dsh service probes (web server, llm, system prompt, skills,
 * attachments, host defaults), all degrading to "absent" when unavailable.
 */

import { createSubLogger } from "../../../../logger.ts";
import type { TeamAgentOptions } from "../../../../team/agent-options.ts";
import type { DraftLlm } from "../../../../copilot/draft/suggest.ts";
import type { DshSystemPromptRegistry } from "../context/system-prompt.ts";
import type { DshWebServerRouteRegistrar } from "../web/routes/web-role-switch-route.ts";
import type { DshSkillProvider, DshSkillProviderControl, DshSkillProviderLike } from "../roles/skill-provider.ts";
import type { DshLlmRuntimeLike, DshServiceContext } from "./context-probes.ts";

const log = createSubLogger("dsh-plugin");

function probeFailed(service: string, error: unknown, stage: "property" | "get" | "call"): void {
  log.debug("optional dsh service probe failed", {
    service,
    stage,
    error: error instanceof Error ? error.message : String(error),
  });
}

/**
 * Structurally probe the cordis ctx for the dsh host web server service.
 *
 * The dsh host registers its webserver as a named service
 * (`ctx.get("webServer")`, `@deepseek-ai/dsh-host-webserver`) ONLY when the
 * web profile is active; headless profiles have no web server, so this probe
 * returns `undefined` and the plugin skips `/rolebox` route registration
 * gracefully. The service is consumed by duck typing (the structural
 * `register(route)` surface — see {@link DshWebServerRouteRegistrar}), so a
 * missing `get`, a throw on an unknown name, or a non-conforming value all
 * resolve to "absent" rather than failing the boot.
 */
export function probeWebServer(
  ctx: DshServiceContext,
): DshWebServerRouteRegistrar | undefined {
  let service: unknown;
  try {
    service = typeof ctx.get === "function" ? ctx.get("webServer") : undefined;
  } catch (error) {
    probeFailed("webServer", error, "get");
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { register?: unknown }).register === "function"
  ) {
    return service as DshWebServerRouteRegistrar;
  }
  return undefined;
}

/**
 * Structurally probe the cordis ctx for the dsh llm service's one-shot
 * streaming seam (`ctx.get("llm")`, `@deepseek-ai/dsh-llm`).
 *
 * The draft suggester needs `stream(options)` — the SAME seam the memory
 * query scout consumes — not the adapter registry (`listProviders()`), so this
 * probe accepts the service only when `stream` is a function. Like every
 * optional-service probe it is deliberately NOT part of the `inject` roster:
 * a profile without the llm service degrades to `disabled/llm-unavailable` for
 * draft suggestions and the plugin keeps booting. A missing `get`, a throw on
 * the unknown name, or a non-conforming value all resolve to "absent".
 */
export function probeLlm(ctx: DshServiceContext): DraftLlm | undefined {
  let service: unknown;
  try {
    service = typeof ctx.get === "function" ? ctx.get("llm") : undefined;
  } catch (error) {
    probeFailed("llm", error, "get");
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { stream?: unknown }).stream === "function"
  ) {
    return service as DraftLlm;
  }
  return undefined;
}

/**
 * Structurally probe the cordis ctx for the dsh system-prompt registry
 * service (`@deepseek-ai/dsh-system-prompt`).
 *
 * The service may surface either as a direct `ctx.systemPrompt` property
 * (the host injects the registry onto the context) or through the
 * named-service resolver `ctx.get("systemPrompt")` — both are probed,
 * mirroring {@link probeWebServer}. Full profiles mount the registry (the
 * `system-prompt` bundle row); headless profiles have no model-facing prompt
 * assembly, so this probe returns `undefined` and the plugin skips the
 * rolebox prompt contributions gracefully.
 *
 * The property read is deliberately NOT trusted as the whole probe: a
 * service mounted by a SIBLING plugin fiber (the real profile shape — the
 * bundle loader mounts every row via `ctx.plugin()`, so the registry lives
 * in another plugin's fiber) is invisible to the property-resolver walk,
 * which only climbs ANCESTOR fibers and THROWS on an unknown name. A throw
 * from `ctx.systemPrompt` therefore falls through to the named-service
 * resolver, which reads the shared reflect store across fibers. The service
 * is consumed by duck typing (the structural `section(entry)` /
 * `context(entry)` surface — see {@link DshSystemPromptRegistry}), so a
 * missing `get`, a throw on an unknown name, or a non-conforming value all
 * resolve to "absent" rather than failing the boot. The probe is
 * deliberately NOT gated on the `inject` roster: an optional service must
 * not gate plugin activation.
 */
export function probeSystemPrompt(
  ctx: DshServiceContext,
): DshSystemPromptRegistry | undefined {
  let service: unknown;
  try {
    service = ctx.systemPrompt;
  } catch (error) {
    // Sibling-fiber service (full profile) — the property read throws;
    // fall through to the cross-fiber named-service resolver below.
    probeFailed("systemPrompt", error, "property");
    service = undefined;
  }
  if (service === undefined && typeof ctx.get === "function") {
    try {
      service = ctx.get("systemPrompt");
    } catch (error) {
      probeFailed("systemPrompt", error, "get");
      return undefined;
    }
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { section?: unknown }).section === "function" &&
    typeof (service as { context?: unknown }).context === "function"
  ) {
    return service as DshSystemPromptRegistry;
  }
  return undefined;
}

/**
 * Structural dsh skill-registry service (`@deepseek-ai/dsh-skill`
 * `ctx.skills`), SDK-free. Only the `registerProvider` seam is consumed; the
 * candidate/definition surface is owned by the skill-provider module
 * (`DshSkillProviderLike`). Matches the verified rc.6 signature
 * (`dsh-skill/lib/types/index.d.ts:249`):
 * `registerProvider(create: (control) => SkillProvider): () => void`.
 */
interface DshSkillRegistryLike {
  /**
   * Register a LAZY skill provider. `create` is invoked once with the
   * registration control and must return a provider; the returned disposer
   * unregisters it.
   */
  registerProvider(
    create: (control: DshSkillProviderControl) => DshSkillProviderLike,
  ): () => void;
}

/**
 * Structurally probe the cordis ctx for the dsh skill-registry service
 * (`@deepseek-ai/dsh-skill` `ctx.skills`).
 *
 * The service may surface either as a direct `ctx.skills` property (the host
 * injects the registry onto the context) or through the named-service resolver
 * `ctx.get("skills")` — both are probed, mirroring {@link probeSystemPrompt}.
 * Full profiles mount the `dsh-skill` registry row; headless / minimal
 * profiles have no model-facing skill registry, so this probe returns
 * `undefined` (the same no-op marker as {@link probeAgentRegistry}) and the
 * plugin keeps booting with rolebox's skill provider absent.
 *
 * The property read is deliberately NOT trusted as the whole probe: a service
 * mounted by a SIBLING plugin fiber (the real profile shape) is invisible to
 * the property-resolver walk, which only climbs ANCESTOR fibers and THROWS on
 * an unknown name. A throw from `ctx.skills` therefore falls through to the
 * named-service resolver, which reads the shared reflect store across fibers.
 * The service is consumed by duck typing (a callable `registerProvider` — see
 * {@link DshSkillRegistryLike}), so a missing `get`, a throw on an unknown
 * name, or a non-conforming value all resolve to "absent" rather than failing
 * the boot. The probe is deliberately NOT gated on the `inject` roster: an
 * optional service must not gate plugin activation.
 */
export function probeSkillRegistry(
  ctx: DshServiceContext,
): DshSkillRegistryLike | undefined {
  let service: unknown;
  try {
    service = ctx.skills;
  } catch (error) {
    // Sibling-fiber service (full profile) — the property read throws;
    // fall through to the cross-fiber named-service resolver below.
    probeFailed("skills", error, "property");
    service = undefined;
  }
  if (service === undefined && typeof ctx.get === "function") {
    try {
      service = ctx.get("skills");
    } catch (error) {
      probeFailed("skills", error, "get");
      return undefined;
    }
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { registerProvider?: unknown }).registerProvider === "function"
  ) {
    return service as DshSkillRegistryLike;
  }
  return undefined;
}

/**
 * Structural mirror of the host's image-attachment service.
 *
 * THE OWNING MODULE IS `src/platform/adapters/dsh/tools/attachment.ts` (the
 * media-transport node). This LOCAL declaration is deliberate: the entry
 * declares the seam it consumes so this file compiles and is reviewable on its
 * own, instead of depending on a module another node writes in parallel. The
 * shape mirrors the agreed contract — `saveImage({ data, mediaType, name? })`
 * resolves to `{ attachmentId, mediaType, bytes, width, height, name? }` — and
 * is consumed STRUCTURALLY (duck typed on `saveImage`), never value-imported,
 * exactly like `ctx.agents` / `ctx.skills`.
 */
export interface DshAttachmentService {
  saveImage(input: {
    data: Uint8Array;
    mediaType: string;
    name?: string;
  }): Promise<{
    attachmentId: string;
    mediaType: string;
    bytes: number;
    width: number;
    height: number;
    name?: string;
  }>;
}

/**
 * Structurally probe the cordis ctx for the host's image-attachment service
 * (structural subset — see {@link DshAttachmentService}), with the same
 * optional-service discipline as {@link probeSkillRegistry}: not in the `inject`
 * roster, a direct property read (which can throw before the dependency is
 * injected, and does throw for a service mounted by a SIBLING plugin fiber),
 * then the named-service resolver. Both spellings are probed — `attachments`
 * (the harness service name) and `attachment` — because the mounted property
 * and the service id must agree with whatever the profile registered; every
 * read is duck typed on `saveImage`, so a missing `get`, a throw, or a
 * non-conforming value all resolve to "absent" and the tool factory keeps its
 * text-only output instead of failing the boot.
 */
export function probeAttachments(ctx: DshServiceContext): DshAttachmentService | undefined {
  const reads: Array<() => unknown> = [
    () => ctx.attachments,
    () => (typeof ctx.get === "function" ? ctx.get("attachments") : undefined),
    () => (typeof ctx.get === "function" ? ctx.get("attachment") : undefined),
  ];
  for (const read of reads) {
    let service: unknown;
    try {
      service = read();
    } catch (error) {
      probeFailed("attachments", error, "get");
      service = undefined;
    }
    if (
      service !== undefined &&
      service !== null &&
      typeof (service as { saveImage?: unknown }).saveImage === "function"
    ) {
      return service as DshAttachmentService;
    }
  }
  return undefined;
}

/**
 * Structurally probe the cordis ctx for the dsh llm service
 * (`ctx.llm`, `@deepseek-ai/dsh-llm`).
 *
 * The llm service is the adapter registry that answers "does a provider route
 * have a registered adapter?" (`listProviders()`), which is exactly the check
 * that prevents a split rolebox model from routing a spawn through an
 * unregistered provider and failing with `NO_ADAPTER`. It is always mounted in
 * a full dsh profile, but it is NOT in the `inject` roster (an optional probe
 * must not gate plugin activation), so this resolves it structurally: try the
 * direct `ctx.llm` property first, and — because a service mounted by a SIBLING
 * plugin fiber throws on the property-resolver walk (mirroring
 * {@link probeSystemPrompt}) — fall through to the named-service resolver
 * `ctx.get("llm")`. The value is consumed by duck typing (the structural
 * `listProviders()` surface — see {@link DshLlmRuntimeLike}), so a missing
 * `get`, a throw, or a non-conforming value all resolve to "absent" and the
 * registrar keeps its pre-safety behavior (emit the split unchanged).
 */
export function probeLlmRoutes(
  ctx: DshServiceContext,
): DshLlmRuntimeLike | undefined {
  let service: unknown;
  try {
    service = ctx.llm;
  } catch (error) {
    // Sibling-fiber service (full profile) — the property read throws;
    // fall through to the cross-fiber named-service resolver below.
    probeFailed("llm", error, "property");
    service = undefined;
  }
  if (service === undefined && typeof ctx.get === "function") {
    try {
      service = ctx.get("llm");
    } catch (error) {
      probeFailed("llm", error, "get");
      return undefined;
    }
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { listProviders?: unknown }).listProviders === "function"
  ) {
    return service as DshLlmRuntimeLike;
  }
  return undefined;
}

/**
 * Minimal structural surface of the host's default model service
 * (`ctx.get("agentDefaultModel")`).
 *
 * Only `currentSelection()` is read: the CURRENT default is what a peer without
 * a usable role model inherits, and a host may change it while rolebox runs, so
 * the value is read lazily per use rather than captured at boot.
 */
interface DshAgentDefaultModelLike {
  currentSelection(): { provider?: unknown; model?: unknown; reasoningEffort?: unknown } | undefined;
}

/**
 * Structurally probe the cordis ctx for the host default model service.
 *
 * The service is OPTIONAL — a minimal or headless test double has no such
 * service, and a host that mounts it from a sibling plugin fiber throws on the
 * property walk — so every failure degrades to "no host default" instead of
 * gating plugin activation.
 */
export function probeAgentDefaultModel(
  ctx: DshServiceContext,
): DshAgentDefaultModelLike | undefined {
  if (typeof ctx.get !== "function") return undefined;
  let service: unknown;
  try {
    service = ctx.get("agentDefaultModel");
  } catch (error) {
    probeFailed("agentDefaultModel", error, "get");
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { currentSelection?: unknown }).currentSelection === "function"
  ) {
    return service as DshAgentDefaultModelLike;
  }
  return undefined;
}

/**
 * Read the host's current default selection as agent options.
 *
 * Only a complete provider+model pair is usable: a partial selection cannot be
 * paired with a role's own model without inventing a route.
 *
 * @returns The default selection, or `undefined` when the host exposes none.
 */
export function readHostAgentDefaults(
  ctx: DshServiceContext,
): TeamAgentOptions | undefined {
  const service = probeAgentDefaultModel(ctx);
  if (!service) return undefined;
  let selection: unknown;
  try {
    selection = service.currentSelection();
  } catch (error) {
    probeFailed("agentDefaultModel", error, "call");
    return undefined;
  }
  if (selection === null || typeof selection !== "object") return undefined;
  const { provider, model, reasoningEffort } = selection as {
    provider?: unknown;
    model?: unknown;
    reasoningEffort?: unknown;
  };
  if (typeof provider !== "string" || !provider) return undefined;
  if (typeof model !== "string" || !model) return undefined;
  return {
    provider,
    model,
    ...(typeof reasoningEffort === "string" && reasoningEffort
      ? { reasoningEffort }
      : {}),
  };
}

