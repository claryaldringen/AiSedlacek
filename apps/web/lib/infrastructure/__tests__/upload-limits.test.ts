import { describe, it, expect, vi, afterEach } from 'vitest';
import { getMaxFileSizeBytes, getMaxFileSizeMb } from '../upload-limits';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getMaxFileSizeMb', () => {
  it('defaults to 20 MB when the variable is not set', () => {
    vi.stubEnv('MAX_FILE_SIZE_MB', '');

    expect(getMaxFileSizeMb()).toBe(20);
    expect(getMaxFileSizeBytes()).toBe(20 * 1024 * 1024);
  });

  it('uses a valid whole number', () => {
    vi.stubEnv('MAX_FILE_SIZE_MB', ' 35 ');

    expect(getMaxFileSizeMb()).toBe(35);
    expect(getMaxFileSizeBytes()).toBe(35 * 1024 * 1024);
  });

  // Holé parseInt dalo NaN (limit vypnutý – `x > NaN` je vždy false) nebo
  // u „20MB“ potichu 20, u „1e3“ 1.
  it.each(['abc', '20MB', '1e3', '-5', '0', '12.5', 'NaN', 'Infinity', '99999999999999999999'])(
    'falls back to the default for "%s" – the limit can never be switched off',
    (value) => {
      vi.stubEnv('MAX_FILE_SIZE_MB', value);

      const bytes = getMaxFileSizeBytes();
      expect(getMaxFileSizeMb()).toBe(20);
      expect(Number.isFinite(bytes)).toBe(true);
      expect(21 * 1024 * 1024 > bytes).toBe(true);
    },
  );
});
