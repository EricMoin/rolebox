import {
  HostCredentialVault,
  type HostCredentialVaultOptions,
} from "../../../src/graph/host/credential-vault.ts";
import {
  HostExecutionIndex,
  type HostExecutionIndexOptions,
} from "../../../src/graph/host/execution-index.ts";
import {
  registerTempTreeCleanup,
  trackFixtureStore,
} from "../../helpers/temp-dirs.ts";
import { closeTestHostCredentialIsolations } from "./credential-isolation.ts";

// Graph fixture resources still follow the shared temp-tree teardown contract:
// `removeTempTree`/`removeTempTrees` are owned by tests/helpers/temp-dirs.ts and
// this module registers the graph credential-vault cleanup there. The previous
// import path stays valid for existing graph tests.
registerTempTreeCleanup(
  "graph:credential-isolations",
  (root) => {
    closeTestHostCredentialIsolations(root);
  },
);

export {
  closeTrackedFixtureStores,
  createTempDir,
  isAtOrUnder,
  releaseTempTreeResources,
  removeTempTree,
  removeTempTrees,
  trackFixtureStore,
} from "../../helpers/temp-dirs.ts";

/**
 * `HostExecutionIndex.open`, with the index's store connection owned by the
 * fixture teardown. An index opened inline and dropped keeps the store file
 * open inside the tree, which is exactly the handle that makes the tree
 * unremovable on Windows.
 */
export function openTrackedExecutionIndex(
  options: HostExecutionIndexOptions,
): HostExecutionIndex {
  return trackFixtureStore(options.root, HostExecutionIndex.open(options));
}

/** `HostCredentialVault.open`, with the vault's store connection owned the same way. */
export function openTrackedCredentialVault(
  options: HostCredentialVaultOptions,
): HostCredentialVault {
  return trackFixtureStore(options.root, HostCredentialVault.open(options));
}
