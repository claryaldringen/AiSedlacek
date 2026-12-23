import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { configureSharp, SHARP_CONCURRENCY } from '../lib/sharp-config';

describe('configureSharp', () => {
  it('vypne cache libvips a omezí počet vláken', () => {
    configureSharp();

    expect(sharp.concurrency()).toBe(SHARP_CONCURRENCY);
    const cache = sharp.cache();
    expect(cache.memory.max).toBe(0);
    expect(cache.files.max).toBe(0);
    expect(cache.items.max).toBe(0);
  });
});
