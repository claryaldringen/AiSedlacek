import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import cs from '@/messages/cs.json';

// Cizí workspace se chová jako neexistující (404) – 403 dostane jen člen, který
// nesmí zapisovat. Připojení pozvánkovým kódem má rate limit a snese souběh.

// ── Mocks ────────────────────────────────────────────────

const mockWorkspaceFindUnique = vi.fn();
const mockWorkspaceUpdate = vi.fn();
const mockWorkspaceDelete = vi.fn();
const mockMemberCreate = vi.fn();
const mockItemCreate = vi.fn();
const mockItemDeleteMany = vi.fn();
const mockCollectionFindUnique = vi.fn();

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    workspace: {
      // Respektuje `include.members.where.userId` (DELETE načítá jen vlastní členství).
      findUnique: async (args: {
        include?: { members?: { where?: { userId?: string } } };
      }): Promise<unknown> => {
        const ws = (await mockWorkspaceFindUnique(args)) as {
          members?: { userId: string }[];
        } | null;
        const only = args.include?.members?.where?.userId;
        if (!ws || !only || !ws.members) return ws;
        return { ...ws, members: ws.members.filter((m) => m.userId === only) };
      },
      update: (...args: unknown[]) => mockWorkspaceUpdate(...args),
      delete: (...args: unknown[]) => mockWorkspaceDelete(...args),
    },
    workspaceMember: { create: (...args: unknown[]) => mockMemberCreate(...args) },
    workspaceItem: {
      create: (...args: unknown[]) => mockItemCreate(...args),
      deleteMany: (...args: unknown[]) => mockItemDeleteMany(...args),
    },
    collection: { findUnique: (...args: unknown[]) => mockCollectionFindUnique(...args) },
    page: { findUnique: vi.fn() },
  },
}));

vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: vi.fn().mockResolvedValue({ userId: 'user-1' }),
}));

const mockRateLimit = vi.fn();
vi.mock('@/lib/infrastructure/rate-limit', () => ({
  rateLimit: (...args: unknown[]) => mockRateLimit(...args),
}));

import {
  PATCH as patchWorkspace,
  DELETE as deleteWorkspace,
} from '@/app/api/workspaces/[id]/route';
import { POST as addItem, DELETE as removeItem } from '@/app/api/workspaces/[id]/items/route';
import { POST as join } from '@/app/api/workspaces/join/route';

// ── Helpers ──────────────────────────────────────────────

function req(method: string, body?: unknown, path = '/api/workspaces/ws-1'): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-locale': 'cs' },
  });
}

const ctx = { params: Promise.resolve({ id: 'ws-1' }) };

function workspace(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ws-1',
    type: 'shared',
    ownerId: 'owner',
    members: [{ userId: 'owner' }],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRateLimit.mockReturnValue({ ok: true, retryAfterSeconds: 0, windowId: 1 });
});

// ── /api/workspaces/[id] ─────────────────────────────────

describe.each([
  ['PATCH', () => patchWorkspace(req('PATCH', { name: 'Nový' }), ctx)],
  ['DELETE', () => deleteWorkspace(req('DELETE'), ctx)],
] as const)('%s /api/workspaces/[id] – cizí workspace', (_method, call) => {
  it.each([
    ['sdílený workspace, kde uživatel není členem', workspace()],
    ['cizí domovský workspace', workspace({ type: 'home' })],
  ])('vrátí 404 pro %s', async (_name, ws) => {
    mockWorkspaceFindUnique.mockResolvedValue(ws);

    const res = await call();

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: cs.api.workspaceNotFound });
    expect(mockWorkspaceUpdate).not.toHaveBeenCalled();
    expect(mockWorkspaceDelete).not.toHaveBeenCalled();
  });

  it('členovi, který není vlastník, vrátí 403', async () => {
    mockWorkspaceFindUnique.mockResolvedValue(
      workspace({ members: [{ userId: 'owner' }, { userId: 'user-1' }] }),
    );

    const res = await call();

    expect(res.status).toBe(403);
    expect(mockWorkspaceUpdate).not.toHaveBeenCalled();
    expect(mockWorkspaceDelete).not.toHaveBeenCalled();
  });

  it('veřejný a vlastní domovský workspace nejde měnit (403)', async () => {
    mockWorkspaceFindUnique.mockResolvedValue(
      workspace({ id: 'public-workspace', type: 'public', ownerId: null, members: [] }),
    );
    expect((await call()).status).toBe(403);

    mockWorkspaceFindUnique.mockResolvedValue(
      workspace({ type: 'home', ownerId: 'user-1', members: [{ userId: 'user-1' }] }),
    );
    expect((await call()).status).toBe(403);
  });
});

describe('/api/workspaces/[id] – vlastník', () => {
  it('přejmenuje a smaže sdílený workspace', async () => {
    mockWorkspaceFindUnique.mockResolvedValue(
      workspace({ ownerId: 'user-1', members: [{ userId: 'user-1' }] }),
    );
    mockWorkspaceUpdate.mockResolvedValue({ id: 'ws-1', name: 'Nový' });

    expect((await patchWorkspace(req('PATCH', { name: 'Nový' }), ctx)).status).toBe(200);
    expect((await deleteWorkspace(req('DELETE'), ctx)).status).toBe(200);
    expect(mockWorkspaceDelete).toHaveBeenCalledWith({ where: { id: 'ws-1' } });
  });
});

// ── /api/workspaces/[id]/items ───────────────────────────

describe('/api/workspaces/[id]/items – nečlen', () => {
  it.each([
    ['POST', () => addItem(req('POST', { collectionId: 'col-1' }), ctx)],
    ['DELETE', () => removeItem(req('DELETE', { collectionId: 'col-1' }), ctx)],
  ] as const)('%s vrátí 404, ne 403', async (_method, call) => {
    mockWorkspaceFindUnique.mockResolvedValue(workspace());

    const res = await call();

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: cs.api.workspaceNotFound });
    expect(mockItemCreate).not.toHaveBeenCalled();
    expect(mockItemDeleteMany).not.toHaveBeenCalled();
  });

  it('člen nesmí odebrat cizí svazek – 403 (ví, že workspace existuje)', async () => {
    mockWorkspaceFindUnique.mockResolvedValue(
      workspace({ members: [{ userId: 'owner' }, { userId: 'user-1' }] }),
    );
    mockCollectionFindUnique.mockResolvedValue({ userId: 'owner' });

    const res = await removeItem(req('DELETE', { collectionId: 'col-1' }), ctx);

    expect(res.status).toBe(403);
    expect(mockItemDeleteMany).not.toHaveBeenCalled();
  });
});

// ── /api/workspaces/join ─────────────────────────────────

describe('POST /api/workspaces/join', () => {
  const joinReq = (): NextRequest => req('POST', { inviteCode: 'abc' }, '/api/workspaces/join');

  it('omezuje počet pokusů na uživatele (429 s Retry-After) a kód vůbec nehledá', async () => {
    mockRateLimit.mockReturnValue({ ok: false, retryAfterSeconds: 42, windowId: 1 });

    const res = await join(joinReq());

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('42');
    expect(await res.json()).toEqual({ error: cs.api.rateLimited });
    expect(mockRateLimit).toHaveBeenCalledWith('workspace-join:user-1', 10, 10 * 60 * 1000);
    expect(mockWorkspaceFindUnique).not.toHaveBeenCalled();
  });

  it('připojí uživatele a nevrátí pozvánkový kód', async () => {
    mockWorkspaceFindUnique
      .mockResolvedValueOnce(workspace())
      .mockResolvedValueOnce({ id: 'ws-1', inviteCode: 'abc' });
    mockMemberCreate.mockResolvedValue({});

    const res = await join(joinReq());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'ws-1', inviteCode: null });
    expect(mockMemberCreate).toHaveBeenCalledWith({
      data: { workspaceId: 'ws-1', userId: 'user-1', role: 'member' },
    });
  });

  it('souběžný join (P2002) vrátí 409 jako u existujícího členství, ne 500', async () => {
    mockWorkspaceFindUnique.mockResolvedValueOnce(workspace());
    mockMemberCreate.mockRejectedValue(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
    );

    const res = await join(joinReq());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: cs.api.alreadyMember });
  });

  it('jinou chybu databáze nepolyká', async () => {
    mockWorkspaceFindUnique.mockResolvedValueOnce(workspace());
    mockMemberCreate.mockRejectedValue(new Error('DB down'));

    await expect(join(joinReq())).rejects.toThrow('DB down');
  });
});
