import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// Starší tok `ais login` (CLI ≤ 0.2.0): token se vydává přímo ze session. Routa
// se k userId dostane jen přes `withFreshUser` – session zneplatněná resetem
// hesla tak token nevydá.

const state = vi.hoisted(() => ({ sessionUser: 'user-1' as string | null }));
const mockTokenCreate = vi.hoisted(() => vi.fn());
const mockPrune = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@/lib/infrastructure/db', () => ({ prisma: {} }));
vi.mock('@/lib/auth', () => ({
  withFreshUser: vi.fn(async (fn: (tx: unknown, userId: string) => unknown) => {
    if (!state.sessionUser) throw new Error('UNAUTHORIZED');
    return fn({ apiToken: { create: mockTokenCreate } }, state.sessionUser);
  }),
  isUnauthorizedError: (err: unknown) => err instanceof Error && err.message === 'UNAUTHORIZED',
}));
vi.mock('@/lib/infrastructure/api-auth', () => ({
  hashToken: (token: string) => `hash:${token}`,
  pruneApiTokens: mockPrune,
  resolveUserFromToken: vi.fn(),
}));

import { POST } from '@/app/api/auth/cli/token/route';

const request = (): NextRequest =>
  new NextRequest('http://localhost/api/auth/cli/token', { method: 'POST' });

beforeEach(() => {
  vi.clearAllMocks();
  state.sessionUser = 'user-1';
});

describe('POST /api/auth/cli/token', () => {
  it('vydá token přihlášenému uživateli a uloží jen jeho hash', async () => {
    const res = await POST(request());

    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(mockTokenCreate).toHaveBeenCalledWith({
      data: { userId: 'user-1', tokenHash: `hash:${token}`, name: 'CLI' },
    });
    expect(mockPrune).toHaveBeenCalledWith('user-1');
  });

  it('bez platné session (i po resetu hesla) 401 a žádný token', async () => {
    state.sessionUser = null;

    const res = await POST(request());

    expect(res.status).toBe(401);
    expect(mockTokenCreate).not.toHaveBeenCalled();
  });

  it('chyba databáze není „nepřihlášen“', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockTokenCreate.mockRejectedValueOnce(new Error('DB down'));

    const res = await POST(request());

    expect(res.status).toBe(500);
  });
});
