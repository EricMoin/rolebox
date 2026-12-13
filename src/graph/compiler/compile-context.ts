import type { ContractContentSnapshot } from "../contracts/contract-definition.ts";
import type { CompletionPolicyContext } from "./compile-completion.ts";
import type {
  CompileOptions,
  IssueLog,
} from "./compile-types.ts";
import type { CompiledUnresolvedRequirement } from "./plan.ts";

/** The outcome/acceptance accumulation surface one node compilation reads. */
export interface OutcomeCompileScope {
  readonly graphId: string;
  readonly options: CompileOptions | undefined;
  readonly log: IssueLog;
  readonly unresolved: CompiledUnresolvedRequirement[];
}

/**
 * The single objectified context one compilation pass threads through node
 * compilation: the graph identity, options, issue log and the mutable
 * accumulators every node may extend (contract content/identity, unresolved
 * requirements, completion authorizations).
 */
export interface CompileContext extends OutcomeCompileScope {
  readonly declaredOutcomes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly snapshots: Map<string, ContractContentSnapshot>;
  readonly identities: Map<string, Map<string, string>>;
  readonly completion: CompletionPolicyContext;
}
