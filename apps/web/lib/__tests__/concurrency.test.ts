import { describe, it, expect } from 'vitest';
import { countRejected, mapWithConcurrency } from '../concurrency';

describe('mapWithConcurrency', () => {
  it('nepustí víc souběžných volání, než je limit, a zachová pořadí výsledků', async () => {
    let running = 0;
    let maxRunning = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    const results = await mapWithConcurrency(items, 6, async (item) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, (item % 3) + 1));
      running--;
      return item * 2;
    });
    expect(maxRunning).toBe(6);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : null))).toEqual(
      items.map((i) => i * 2),
    );
  });

  it('selhání jedné položky nezastaví ostatní', async () => {
    const results = await mapWithConcurrency([1, 2, 3, 4], 2, async (item) => {
      if (item % 2 === 0) throw new Error(`fail ${item}`);
      return item;
    });
    expect(results.map((r) => r.status)).toEqual([
      'fulfilled',
      'rejected',
      'fulfilled',
      'rejected',
    ]);
    expect(countRejected(results)).toBe(2);
  });

  it('prázdný vstup a nesmyslný limit', async () => {
    expect(await mapWithConcurrency([], 6, async () => 1)).toEqual([]);
    const results = await mapWithConcurrency([1, 2], 0, async (item) => item);
    expect(countRejected(results)).toBe(0);
    expect(results).toHaveLength(2);
  });

  it('předá index položky', async () => {
    const results = await mapWithConcurrency(
      ['a', 'b'],
      6,
      async (item, index) => `${item}${index}`,
    );
    expect(results).toEqual([
      { status: 'fulfilled', value: 'a0' },
      { status: 'fulfilled', value: 'b1' },
    ]);
  });
});
