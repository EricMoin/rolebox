/** Bounded async fan-out for session tools. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isFinite(concurrency) || concurrency < 1) {
    throw new RangeError(
      `mapWithConcurrency requires a positive finite concurrency (got ${concurrency})`,
    );
  }
  if (items.length === 0) return [];
  const width = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = cursor;
      if (index >= items.length) return;
      cursor += 1;
      const item = items[index] as T;
      try {
        results[index] = await fn(item, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return results;
}
