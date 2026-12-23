import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// „Odhlásit všechna CLI“: ze session zruší všechny API tokeny uživatele
// i nevyměněné kódy `ais login` – a jen jeho.

const mocks = vi.hoisted(() => ({
  withFreshUser: vi.fn(),
  tx: {
    apiToken: { deleteMany: vi.fn() },
    cliAuthCode: { deleteMany: vi.fn() },
  },
}));

vi.mock('@/lib/auth', () => ({
  withFreshUser: mocks.withFreshUser,
  isUnauthorizedError: (err: unknown) => err instanceof Error && err.message === 'UNAUTHORIZED',
}));
vi.mock('@/lib/infrastructure/api-locale', () => ({
  getApiTranslations: async () => (key: string) => key,
}));

import { DELETE } from '../cli/tokens/route';

function request(): NextRequest {
  return new NextRequest('http://localhost/api/auth/cli/tokens', { method: 'DELETE' });
}

describe('DELETE /api/auth/cli/tokens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.withFreshUser.mockImplementation(
      async (fn: (tx: typeof mocks.tx, userId: string) => Promise<number>) =>
        fn(mocks.tx, 'user-1'),
    );
    mocks.tx.apiToken.deleteMany.mockResolvedValue({ count: 3 });
    mocks.tx.cliAuthCode.deleteMany.mockResolvedValue({ count: 1 });
  });

  it('zruší tokeny i kódy jen přihlášeného uživatele a vrátí počet', async () => {
    const res = await DELETE(request());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revoked: 3 });
    expect(mocks.tx.apiToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(mocks.tx.cliAuthCode.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
  });

  it('bez platné session vrátí 401 a nic nemaže', async () => {
    mocks.withFreshUser.mockRejectedValue(new Error('UNAUTHORIZED'));

    const res = await DELETE(request());

    expect(res.status).toBe(401);
    expect(mocks.tx.apiToken.deleteMany).not.toHaveBeenCalled();
  });

  it('chyba databáze vrátí 500', async () => {
    mocks.tx.apiToken.deleteMany.mockRejectedValue(new Error('db down'));

    const res = await DELETE(request());

    expect(res.status).toBe(500);
  });
});
