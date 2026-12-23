import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// Historie verzí kontextu svazku na úrovni rout: ruční úprava (PATCH), seznam,
// náhled a obnovení verze – se skutečným `writeCollectionContext` (packages/db)
// nad malým modelem dat v paměti.

// ── Data ─────────────────────────────────────────────────

interface CollectionRow {
  id: string;
  userId: string;
  name: string;
  isPublic: boolean;
  context: string;
  contextLanguage: string | null;
  contextUrls: string[];
  title: string | null;
}

interface VersionRow {
  id: string;
  collectionId: string;
  version: number;
  createdAt: string;
  content: string;
  contextLanguage: string | null;
  contextUrls: string[];
  source: string;
  model: string | null;
}

let collections: Record<string, CollectionRow>;
let versions: VersionRow[];
let currentUser = 'owner';

// Členství ve workspacech historii neotevírá (čte ji jen vlastník) – data tu
// jsou, aby se ověřilo, že ji nedostane člen sdíleného ani „člen“ veřejného workspace.
const WORKSPACES = [
  { type: 'shared', members: ['owner', 'member'], collectionIds: ['col-1'] },
  { type: 'public', members: ['public-member'], collectionIds: ['col-public'] },
];

function resetData(): void {
  collections = {
    'col-1': {
      id: 'col-1',
      userId: 'owner',
      name: 'Kronika',
      isPublic: false,
      context: 'Aktuální kontext',
      contextLanguage: 'en',
      contextUrls: ['https://b.example'],
      title: null,
    },
    'col-public': {
      id: 'col-public',
      userId: 'owner',
      name: 'Veřejný',
      isPublic: true,
      context: 'Veřejný kontext',
      contextLanguage: 'cs',
      contextUrls: [],
      title: null,
    },
    'col-other': {
      id: 'col-other',
      userId: 'stranger',
      name: 'Cizí',
      isPublic: false,
      context: 'Cizí kontext',
      contextLanguage: 'cs',
      contextUrls: [],
      title: null,
    },
  };
  versions = [
    {
      id: 'ver-1',
      collectionId: 'col-1',
      version: 1,
      createdAt: '2026-12-01T10:00:00.000Z',
      content: 'Původní český kontext',
      contextLanguage: 'cs',
      contextUrls: ['https://a.example'],
      source: 'ai_translate',
      model: 'claude-sonnet-5-6',
    },
    {
      id: 'ver-public',
      collectionId: 'col-public',
      version: 1,
      createdAt: '2026-12-02T10:00:00.000Z',
      content: 'Text smazaný před zveřejněním',
      contextLanguage: 'cs',
      contextUrls: [],
      source: 'manual_edit',
      model: null,
    },
    {
      id: 'ver-other',
      collectionId: 'col-other',
      version: 1,
      createdAt: '2026-12-03T10:00:00.000Z',
      content: 'Cizí stará verze',
      contextLanguage: 'cs',
      contextUrls: [],
      source: 'manual_edit',
      model: null,
    },
  ];
}

function pick<T extends object>(row: T, select?: Record<string, boolean>): Partial<T> {
  if (!select) return { ...row };
  return Object.fromEntries(Object.entries(row).filter(([key]) => select[key])) as Partial<T>;
}

// ── Mocks ────────────────────────────────────────────────

const mockVersionCreate = vi.fn();
const mockCollectionUpdate = vi.fn();
const mockCollectionUpdateMany = vi.fn();
const mockTransaction = vi.fn();

vi.mock('@/lib/infrastructure/db', () => {
  const prisma = {
    collection: {
      findUnique: async (args: { where: { id: string }; select?: Record<string, boolean> }) => {
        const row = collections[args.where.id];
        return row ? pick(row, args.select) : null;
      },
      update: async (args: { where: { id: string }; data: Partial<CollectionRow> }) => {
        mockCollectionUpdate(args);
        const row = collections[args.where.id]!;
        Object.assign(row, args.data);
        return { ...row };
      },
      updateMany: async (args: {
        where: { id: string; context: string };
        data: Partial<CollectionRow>;
      }) => {
        mockCollectionUpdateMany(args);
        const row = collections[args.where.id];
        if (!row || row.context !== args.where.context) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      },
    },
    collectionVersion: {
      findMany: async (args: {
        where: { collectionId: string };
        take?: number;
        select?: Record<string, boolean>;
      }) =>
        versions
          .filter((v) => v.collectionId === args.where.collectionId)
          .sort((a, b) => b.version - a.version)
          .slice(0, args.take)
          .map((v) => pick(v, args.select)),
      findFirst: async (args: {
        where: { id?: string; collectionId: string };
        select?: Record<string, boolean>;
      }) => {
        const found = versions
          .filter(
            (v) =>
              v.collectionId === args.where.collectionId &&
              (args.where.id === undefined || v.id === args.where.id),
          )
          .sort((a, b) => b.version - a.version)[0];
        return found ? pick(found, args.select) : null;
      },
      create: async (args: { data: Omit<VersionRow, 'id' | 'createdAt'> }) => {
        await mockVersionCreate(args);
        const row = {
          ...args.data,
          id: `ver-new-${versions.length}`,
          createdAt: '2026-12-23T12:00:00.000Z',
        };
        versions.push(row);
        return row;
      },
    },
    workspaceItem: {
      findFirst: async (args: {
        where: {
          collectionId: string;
          workspace: { members: { some: { userId: string } }; type?: string };
        };
      }) => {
        const { collectionId, workspace } = args.where;
        const hit = WORKSPACES.some(
          (w) =>
            w.collectionIds.includes(collectionId) &&
            w.members.includes(workspace.members.some.userId) &&
            (workspace.type === undefined || w.type === workspace.type),
        );
        return hit ? { id: 'item' } : null;
      },
    },
    $transaction: async (cb: (tx: unknown) => unknown) => {
      mockTransaction();
      return cb(prisma);
    },
  };
  return { prisma };
});

vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: vi.fn(async () => ({ userId: currentUser })),
  resolveUserId: vi.fn(async () => ({ userId: currentUser })),
}));

vi.mock('@/lib/public-collections', () => ({ invalidatePublicCollections: vi.fn() }));

import { PATCH as patchCollection } from '@/app/api/collections/[id]/route';
import { GET as listVersions } from '@/app/api/collections/[id]/versions/route';
import { GET as getVersion } from '@/app/api/collections/[id]/versions/[versionId]/route';
import { POST as restoreVersion } from '@/app/api/collections/[id]/versions/[versionId]/restore/route';

// ── Helpers ──────────────────────────────────────────────

const HEADERS = { 'Content-Type': 'application/json', 'x-locale': 'cs' };

async function patch(user: string, id: string, body: unknown): Promise<Response> {
  currentUser = user;
  const req = new NextRequest(`http://localhost/api/collections/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
    headers: HEADERS,
  });
  return patchCollection(req, { params: Promise.resolve({ id }) });
}

async function list(user: string, id: string): Promise<Response> {
  currentUser = user;
  const req = new NextRequest(`http://localhost/api/collections/${id}/versions`, {
    headers: HEADERS,
  });
  return listVersions(req, { params: Promise.resolve({ id }) });
}

function versionCtx(
  id: string,
  versionId: string,
): { params: Promise<{ id: string; versionId: string }> } {
  return { params: Promise.resolve({ id, versionId }) };
}

async function detail(user: string, id: string, versionId: string): Promise<Response> {
  currentUser = user;
  const req = new NextRequest(`http://localhost/api/collections/${id}/versions/${versionId}`, {
    headers: HEADERS,
  });
  return getVersion(req, versionCtx(id, versionId));
}

async function restore(user: string, id: string, versionId: string): Promise<Response> {
  currentUser = user;
  const req = new NextRequest(
    `http://localhost/api/collections/${id}/versions/${versionId}/restore`,
    { method: 'POST', headers: HEADERS },
  );
  return restoreVersion(req, versionCtx(id, versionId));
}

function versionsOf(collectionId: string): VersionRow[] {
  return versions.filter((v) => v.collectionId === collectionId);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockVersionCreate.mockResolvedValue(undefined);
  resetData();
});

// ── PATCH /api/collections/[id] – ruční úprava ──────────

describe('PATCH /api/collections/[id] – verze při ruční úpravě kontextu', () => {
  it('uloží předchozí kontext jako verzi se zdrojem manual_edit', async () => {
    const res = await patch('owner', 'col-1', { context: 'Ručně upravený kontext' });

    expect(res.status).toBe(200);
    expect((await res.json()).context).toBe('Ručně upravený kontext');
    expect(collections['col-1']!.context).toBe('Ručně upravený kontext');
    // Jazyk ruční úprava nemění
    expect(collections['col-1']!.contextLanguage).toBe('en');
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockVersionCreate).toHaveBeenCalledWith({
      data: {
        collectionId: 'col-1',
        version: 2,
        content: 'Aktuální kontext',
        contextLanguage: 'en',
        contextUrls: ['https://b.example'],
        source: 'manual_edit',
        model: null,
      },
    });
  });

  it('nezměněný text verzi nevytvoří, ostatní pole uloží', async () => {
    const res = await patch('owner', 'col-1', {
      context: 'Aktuální kontext',
      contextUrls: [],
      title: 'Název',
    });

    expect(res.status).toBe(200);
    expect(mockVersionCreate).not.toHaveBeenCalled();
    expect(collections['col-1']).toMatchObject({ contextUrls: [], title: 'Název' });
  });

  it('úprava jiných polí kontext ani historii nemění', async () => {
    const res = await patch('owner', 'col-1', { title: 'Název' });

    expect(res.status).toBe(200);
    expect(mockCollectionUpdate).toHaveBeenCalledWith({
      where: { id: 'col-1' },
      data: { title: 'Název' },
    });
    expect(mockCollectionUpdateMany).not.toHaveBeenCalled();
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });

  // Skutečná DB neúspěšnou transakci vrátí zpět – model v paměti to dělá tady.
  function collideAndRollBack(): never {
    collections['col-1']!.context = 'Aktuální kontext';
    throw Object.assign(new Error('unique'), {
      code: 'P2002',
      meta: { modelName: 'CollectionVersion', target: ['collectionId', 'version'] },
    });
  }

  it('kolize čísla verze: transakce se zopakuje a úprava se uloží i s verzí', async () => {
    mockVersionCreate.mockImplementationOnce(async () => collideAndRollBack());

    const res = await patch('owner', 'col-1', { context: 'Ručně upravený kontext' });

    expect(res.status).toBe(200);
    expect(mockTransaction).toHaveBeenCalledTimes(2);
    expect(collections['col-1']!.context).toBe('Ručně upravený kontext');
    expect(versionsOf('col-1').map((v) => v.content)).toContain('Aktuální kontext');
  });

  it('trvalá kolize čísla verze není „obsazený slug“ a kontext zůstane', async () => {
    mockVersionCreate.mockImplementation(async () => collideAndRollBack());
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await patch('owner', 'col-1', { context: 'Ručně upravený kontext' });
    errorSpy.mockRestore();

    expect(res.status).toBe(500);
    expect(mockTransaction).toHaveBeenCalledTimes(5);
    expect(collections['col-1']!.context).toBe('Aktuální kontext');
  });

  it('kontext delší než 100 000 znaků odmítne (400) a nic nezapíše', async () => {
    const res = await patch('owner', 'col-1', { context: 'x'.repeat(100_001) });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Kontext je příliš dlouhý (nejvýš 100000 znaků)');
    expect(collections['col-1']!.context).toBe('Aktuální kontext');
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });

  it('kontext přesně na stropu uloží; dřívější delší kontext jde uložit beze změny textu', async () => {
    expect((await patch('owner', 'col-1', { context: 'x'.repeat(100_000) })).status).toBe(200);

    const legacy = 'y'.repeat(120_000);
    collections['col-1']!.context = legacy;
    const res = await patch('owner', 'col-1', { context: legacy, contextUrls: [] });

    expect(res.status).toBe(200);
    expect(collections['col-1']!.contextUrls).toEqual([]);
  });

  it('cizí svazek: 404, nic se nezapíše', async () => {
    const res = await patch('member', 'col-1', { context: 'Pokus člena workspace' });

    expect(res.status).toBe(404);
    expect(collections['col-1']!.context).toBe('Aktuální kontext');
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });
});

// ── GET /api/collections/[id]/versions ──────────────────

describe('GET /api/collections/[id]/versions', () => {
  it('vlastník dostane přehled bez textu verzí', async () => {
    const res = await list('owner', 'col-1');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      {
        id: 'ver-1',
        version: 1,
        source: 'ai_translate',
        model: 'claude-sonnet-5-6',
        contextLanguage: 'cs',
        createdAt: '2026-12-01T10:00:00.000Z',
      },
    ]);
  });

  it('člen sdíleného workspace historii nečte (404) – může v ní být text smazaný před sdílením', async () => {
    expect((await list('member', 'col-1')).status).toBe(404);
  });

  it('cizí uživatel dostane 404', async () => {
    expect((await list('stranger', 'col-1')).status).toBe(404);
  });

  it('veřejnost svazku ke čtení historie nestačí (ani „členovi“ veřejného workspace)', async () => {
    expect((await list('stranger', 'col-public')).status).toBe(404);
    expect((await list('public-member', 'col-public')).status).toBe(404);
    expect((await list('owner', 'col-public')).status).toBe(200);
  });

  it('neexistující svazek: 404', async () => {
    expect((await list('owner', 'missing')).status).toBe(404);
  });
});

// ── GET /api/collections/[id]/versions/[versionId] ──────

describe('GET /api/collections/[id]/versions/[versionId]', () => {
  it('vlastník dostane text verze', async () => {
    const res = await detail('owner', 'col-1', 'ver-1');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: 'ver-1',
      content: 'Původní český kontext',
      contextLanguage: 'cs',
      model: 'claude-sonnet-5-6',
    });
  });

  it('člen sdíleného workspace text verze nečte (404)', async () => {
    const res = await detail('member', 'col-1', 'ver-1');

    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain('Původní český kontext');
  });

  it('cizí uživatel a veřejný svazek: 404', async () => {
    expect((await detail('stranger', 'col-1', 'ver-1')).status).toBe(404);
    expect((await detail('stranger', 'col-public', 'ver-public')).status).toBe(404);
  });

  it('verzi cizího svazku nejde přečíst přes vlastní svazek', async () => {
    expect((await detail('owner', 'col-1', 'ver-other')).status).toBe(404);
  });
});

// ── POST …/versions/[versionId]/restore ─────────────────

describe('POST /api/collections/[id]/versions/[versionId]/restore', () => {
  it('obnoví text, jazyk i zdroje a současný stav uloží jako verzi', async () => {
    const res = await restore('owner', 'col-1', 'ver-1');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      context: 'Původní český kontext',
      contextLanguage: 'cs',
      contextUrls: ['https://a.example'],
    });
    expect(collections['col-1']).toMatchObject({
      context: 'Původní český kontext',
      contextLanguage: 'cs',
      contextUrls: ['https://a.example'],
    });
    expect(mockVersionCreate).toHaveBeenCalledWith({
      data: {
        collectionId: 'col-1',
        version: 2,
        content: 'Aktuální kontext',
        contextLanguage: 'en',
        contextUrls: ['https://b.example'],
        source: 'restore',
        model: null,
      },
    });
    // Obnovená verze v historii zůstává
    expect(versionsOf('col-1').map((v) => v.id)).toContain('ver-1');
  });

  it('obnovení verze shodné se současným textem nezmění nic – ani jazyk a URL', async () => {
    collections['col-1']!.context = 'Původní český kontext';

    const res = await restore('owner', 'col-1', 'ver-1');

    expect(res.status).toBe(200);
    // Odpověď nese skutečný stav svazku, ne jazyk a URL z verze
    expect(await res.json()).toEqual({
      context: 'Původní český kontext',
      contextLanguage: 'en',
      contextUrls: ['https://b.example'],
    });
    expect(mockCollectionUpdateMany).not.toHaveBeenCalled();
    expect(mockVersionCreate).not.toHaveBeenCalled();
    expect(collections['col-1']).toMatchObject({
      contextLanguage: 'en',
      contextUrls: ['https://b.example'],
    });
  });

  it('člen sdíleného workspace obnovit nesmí (404), nic se nezmění', async () => {
    const res = await restore('member', 'col-1', 'ver-1');

    expect(res.status).toBe(404);
    expect(collections['col-1']!.context).toBe('Aktuální kontext');
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });

  it('cizí svazek: 404', async () => {
    expect((await restore('owner', 'col-other', 'ver-other')).status).toBe(404);
    expect(collections['col-other']!.context).toBe('Cizí kontext');
  });

  it('verzi cizího svazku nejde obnovit do vlastního svazku', async () => {
    const res = await restore('owner', 'col-1', 'ver-other');

    expect(res.status).toBe(404);
    expect(collections['col-1']!.context).toBe('Aktuální kontext');
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });
});
