import { describe, it, expect } from 'vitest';
import { LatestRequest } from '../latest-request';

describe('LatestRequest', () => {
  it('platí jen naposledy zahájený požadavek a starší se přeruší', () => {
    const guard = new LatestRequest();
    const a = guard.begin();
    expect(a.isCurrent()).toBe(true);
    expect(a.signal.aborted).toBe(false);

    const b = guard.begin();
    expect(a.isCurrent()).toBe(false);
    expect(a.signal.aborted).toBe(true);
    expect(b.isCurrent()).toBe(true);
    expect(b.signal.aborted).toBe(false);
  });

  it('pozdní odpověď staršího požadavku se nezapíše', async () => {
    const guard = new LatestRequest();
    const written: string[] = [];
    const load = async (name: string, delay: number): Promise<void> => {
      const ticket = guard.begin();
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (ticket.isCurrent()) written.push(name);
    };
    await Promise.all([load('A', 20), load('B', 1)]);
    expect(written).toEqual(['B']);
  });

  it('cancel zneplatní rozpracovaný požadavek', () => {
    const guard = new LatestRequest();
    const a = guard.begin();
    guard.cancel();
    expect(a.isCurrent()).toBe(false);
    expect(a.signal.aborted).toBe(true);
    expect(guard.begin().isCurrent()).toBe(true);
  });
});
