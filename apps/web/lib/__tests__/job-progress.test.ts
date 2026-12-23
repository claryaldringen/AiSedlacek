import { describe, it, expect } from 'vitest';
import { jobProgressPercent, takeNewIds } from '../job-progress';

describe('jobProgressPercent', () => {
  it('počítá průběh z kroku dávky', () => {
    expect(jobProgressPercent('Dávka 1/4: čtu stránky (50%)', 0)).toBe(13);
    expect(jobProgressPercent('Dávka 3/4 (0%)', 0)).toBe(50);
    expect(jobProgressPercent('Dávka 4/4 (100%)', 0)).toBe(100);
  });

  it('bez kroku dávky vrátí průběh z API', () => {
    expect(jobProgressPercent('Ukládám výsledky', 40)).toBe(40);
    expect(jobProgressPercent(null, 0)).toBe(0);
    expect(jobProgressPercent('Dávka 2/3', 33)).toBe(33);
    expect(jobProgressPercent(undefined, undefined)).toBeUndefined();
  });

  it('nesmyslný krok nevrátí hodnotu mimo 0–100', () => {
    expect(jobProgressPercent('Dávka 9/2 (100%)', 10)).toBe(100);
    expect(jobProgressPercent('Dávka 1/0 (50%)', 10)).toBe(10);
  });
});

describe('takeNewIds', () => {
  it('vrátí jen dosud neviděná ID a zapamatuje si je', () => {
    const seen = new Set(['a']);
    expect(takeNewIds(seen, ['a', 'b', 'c', 'b'])).toEqual(['b', 'c']);
    expect(takeNewIds(seen, ['a', 'b', 'c'])).toEqual([]);
    expect([...seen]).toEqual(['a', 'b', 'c']);
  });
});
