/**
 * Small bounded-collection helpers for long-lived platform adapters.
 *
 * Several harness adapters are loaded once for the lifetime of the host
 * process. Registries that remember completed sessions/tasks/executions must
 * have an upper bound; these helpers implement simple insertion-order LRU-style
 * caps without adding a dependency.
 */

/**
 * Insert/update `key` in a Map and evict the oldest keys until `limit` is met.
 * Re-setting an existing key moves it to the newest position.
 *
 * @param onEvict Optional callback invoked for each evicted key.
 * @returns The evicted keys, oldest first.
 */
export function setBoundedMap<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  limit: number,
  onEvict?: (key: K, value: V) => void,
): K[] {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  const evicted: K[] = [];
  if (!Number.isFinite(limit) || limit < 0) return evicted;
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    const oldValue = map.get(oldest.value) as V;
    map.delete(oldest.value);
    evicted.push(oldest.value);
    onEvict?.(oldest.value, oldValue);
  }
  return evicted;
}

/**
 * Add one member to a Set and evict the oldest members until `limit` is met.
 * Re-adding an existing member moves it to the newest position.
 */
export function addBoundedSet<T>(set: Set<T>, value: T, limit: number): T[] {
  if (set.has(value)) set.delete(value);
  set.add(value);
  const evicted: T[] = [];
  if (!Number.isFinite(limit) || limit < 0) return evicted;
  while (set.size > limit) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
    evicted.push(oldest.value);
  }
  return evicted;
}
