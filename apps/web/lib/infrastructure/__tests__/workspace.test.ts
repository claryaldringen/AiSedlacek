import { describe, it, expect, vi, beforeEach } from 'vitest';

// ensureWorkspaces běží při každém GET /api/workspaces – v ustáleném stavu
// nesmí nic zapisovat.

const mockWorkspaceFindUnique = vi.fn();
const mockWorkspaceUpsert = vi.fn();
const mockWorkspaceFindFirst = vi.fn();
const mockWorkspaceCreate = vi.fn();
const mockCollectionFindMany = vi.fn();
const mockItemCreateMany = vi.fn();

vi.mock('../db', () => ({
  prisma: {
    workspace: {
      findUnique: (...args: unknown[]) => mockWorkspaceFindUnique(...args),
      upsert: (...args: unknown[]) => mockWorkspaceUpsert(...args),
      findFirst: (...args: unknown[]) => mockWorkspaceFindFirst(...args),
      create: (...args: unknown[]) => mockWorkspaceCreate(...args),
    },
    collection: { findMany: (...args: unknown[]) => mockCollectionFindMany(...args) },
    workspaceItem: { createMany: (...args: unknown[]) => mockItemCreateMany(...args) },
  },
}));

import { ensureWorkspaces, PUBLIC_WORKSPACE_ID } from '../workspace';

beforeEach(() => {
  vi.clearAllMocks();
  mockWorkspaceFindUnique.mockResolvedValue({ id: PUBLIC_WORKSPACE_ID });
  mockWorkspaceFindFirst.mockResolvedValue({ id: 'home-1' });
  mockCollectionFindMany.mockResolvedValue([]);
  mockItemCreateMany.mockResolvedValue({ count: 0 });
});

describe('ensureWorkspaces', () => {
  it('writes nothing when both workspaces exist and every collection is filed', async () => {
    const result = await ensureWorkspaces('user-1');

    expect(result).toEqual({ homeId: 'home-1', publicId: PUBLIC_WORKSPACE_ID });
    expect(mockWorkspaceUpsert).not.toHaveBeenCalled();
    expect(mockWorkspaceCreate).not.toHaveBeenCalled();
    expect(mockItemCreateMany).not.toHaveBeenCalled();
  });

  it('asks only for collections missing from the workspace', async () => {
    await ensureWorkspaces('user-1');

    expect(mockCollectionFindMany).toHaveBeenNthCalledWith(1, {
      where: { isPublic: true, workspaceItems: { none: { workspaceId: PUBLIC_WORKSPACE_ID } } },
      select: { id: true },
    });
    expect(mockCollectionFindMany).toHaveBeenNthCalledWith(2, {
      where: { userId: 'user-1', workspaceItems: { none: { workspaceId: 'home-1' } } },
      select: { id: true },
    });
  });

  it('files only the missing collections', async () => {
    mockCollectionFindMany
      .mockResolvedValueOnce([{ id: 'pub-new' }])
      .mockResolvedValueOnce([{ id: 'own-new' }]);

    await ensureWorkspaces('user-1');

    expect(mockItemCreateMany).toHaveBeenNthCalledWith(1, {
      data: [{ workspaceId: PUBLIC_WORKSPACE_ID, collectionId: 'pub-new' }],
      skipDuplicates: true,
    });
    expect(mockItemCreateMany).toHaveBeenNthCalledWith(2, {
      data: [{ workspaceId: 'home-1', collectionId: 'own-new' }],
      skipDuplicates: true,
    });
  });

  it('picks the home workspace deterministically (oldest first)', async () => {
    await ensureWorkspaces('user-1');

    expect(mockWorkspaceFindFirst).toHaveBeenCalledWith({
      where: { ownerId: 'user-1', type: 'home' },
      orderBy: { createdAt: 'asc' },
    });
  });

  it('creates the public and the home workspace when they are missing', async () => {
    mockWorkspaceFindUnique.mockResolvedValue(null);
    mockWorkspaceFindFirst.mockResolvedValue(null);
    mockWorkspaceCreate.mockResolvedValue({ id: 'home-new' });

    const result = await ensureWorkspaces('user-1');

    expect(mockWorkspaceUpsert).toHaveBeenCalledTimes(1);
    expect(mockWorkspaceCreate).toHaveBeenCalledTimes(1);
    expect(result.homeId).toBe('home-new');
  });
});
