import { pathToFileURL } from "node:url";

/**
 * Cache of dynamically imported modules that can be refreshed in-process.
 *
 * Node's ESM module cache is keyed by URL and is not cleared by dropping a
 * local Map entry. Each load therefore gets a unique query revision so a
 * cleared cache imports the current file contents again.
 */
export class ReloadableModuleCache<T extends object> {
  private readonly entries = new Map<string, Promise<T | null>>();
  private revision = 0;
  private sequence = 0;

  async load(
    absolutePath: string,
    onError: (err: unknown) => void,
  ): Promise<T | null> {
    const cached = this.entries.get(absolutePath);
    if (cached !== undefined) return cached;

    const url = pathToFileURL(absolutePath);
    url.searchParams.set("roleboxRevision", `${this.revision}.${++this.sequence}`);
    const promise = (async (): Promise<T | null> => {
      try {
        return (await import(url.href)) as T;
      } catch (err) {
        // The callback is observational: a throwing onError must not turn the
        // documented `T | null` contract into a rejected, permanently cached
        // promise.
        try {
          onError(err);
        } catch {
          // Ignore reporter failure and keep the load contract.
        }
        return null;
      }
    })();
    this.entries.set(absolutePath, promise);

    const mod = await promise;
    if (mod === null && this.entries.get(absolutePath) === promise) {
      // A failed import is transient (file may be created/fixed later); do not
      // pin the failure until the process exits.
      this.entries.delete(absolutePath);
    }
    return mod;
  }

  clear(): void {
    this.entries.clear();
    this.revision += 1;
  }
}
