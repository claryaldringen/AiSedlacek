import { describe, it, expect, afterEach, vi } from 'vitest';
import { DEFAULT_BASE_URL, getBaseUrl } from '../base-url';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getBaseUrl', () => {
  it('bez NEXTAUTH_URL vrátí produkční doménu .com', () => {
    vi.stubEnv('NEXTAUTH_URL', '');
    expect(getBaseUrl()).toBe('https://aisedlacek.com');
    expect(DEFAULT_BASE_URL).toBe('https://aisedlacek.com');
  });

  it('použije NEXTAUTH_URL a odstraní koncové lomítko', () => {
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3003/');
    expect(getBaseUrl()).toBe('http://localhost:3003');
  });

  it('neplatná hodnota nebo jiné schéma padá na výchozí doménu', () => {
    vi.stubEnv('NEXTAUTH_URL', 'not a url');
    expect(getBaseUrl()).toBe(DEFAULT_BASE_URL);
    vi.stubEnv('NEXTAUTH_URL', 'javascript:alert(1)');
    expect(getBaseUrl()).toBe(DEFAULT_BASE_URL);
  });
});
