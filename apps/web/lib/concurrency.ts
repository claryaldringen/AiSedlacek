/**
 * Spustí `fn` nad všemi položkami s nejvýš `limit` souběžnými voláními
 * (hromadné PATCH/DELETE z workspace – stovky požadavků naráz by zahltily
 * prohlížeč i rate limit). Výsledky jsou ve stejném pořadí jako `items`;
 * selhání jedné položky ostatní nezastaví.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index] as T, index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

/** Počet selhaných položek ve výsledku `mapWithConcurrency`. */
export function countRejected(results: readonly PromiseSettledResult<unknown>[]): number {
  let failed = 0;
  for (const result of results) if (result.status === 'rejected') failed++;
  return failed;
}
