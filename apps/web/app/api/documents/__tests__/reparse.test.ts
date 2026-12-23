import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import cs from '@/messages/cs.json';

// ── Mocks ────────────────────────────────────────────────

const mockDocFindUnique = vi.fn();
const mockPageUpdateMany = vi.fn();
const mockTransaction = vi.fn();

// Klient uvnitř transakce – zaznamenává pořadí operací.
const ops: { op: string; args: unknown }[] = [];
const mockTxDocFind = vi.fn();
const mockTranslationFindMany = vi.fn();
const mockTxVersionFindFirst = vi.fn();
const mockTxVersionCreateMany = vi.fn();
function record(op: string) {
  return async (args: unknown): Promise<unknown> => {
    ops.push({ op, args });
    return {};
  };
}
const tx = {
  document: {
    findUniqueOrThrow: (...args: unknown[]) => mockTxDocFind(...args),
    update: record('document.update'),
  },
  documentVersion: {
    findFirst: (...args: unknown[]) => mockTxVersionFindFirst(...args),
    createMany: (args: unknown) => {
      ops.push({ op: 'documentVersion.createMany', args });
      return mockTxVersionCreateMany(args);
    },
  },
  translation: { upsert: record('translation.upsert') },
  glossaryEntry: {
    deleteMany: record('glossary.deleteMany'),
    createMany: record('glossary.createMany'),
  },
};

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    document: { findUnique: (...args: unknown[]) => mockDocFindUnique(...args) },
    page: { updateMany: (...args: unknown[]) => mockPageUpdateMany(...args) },
    translation: { findMany: (...args: unknown[]) => mockTranslationFindMany(...args) },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: vi.fn().mockResolvedValue({ userId: 'user-1' }),
}));

import { POST } from '@/app/api/documents/[id]/reparse/route';

// ── Helpers ──────────────────────────────────────────────

function raw(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    transcription: 'Nový přepis',
    detectedLanguage: 'cs-old',
    translation: 'Nový překlad',
    translationLanguage: 'cs',
    context: 'Nový kontext',
    glossary: [{ term: 'purkmistr', definition: 'starosta' }],
    ...overrides,
  });
}

function makeRequest(): NextRequest {
  return new NextRequest('http://localhost/api/documents/doc-1/reparse', {
    method: 'POST',
    headers: { 'x-locale': 'cs' },
  });
}

const routeContext = { params: Promise.resolve({ id: 'doc-1' }) };

function opArgs(op: string): Record<string, unknown> {
  return ops.find((o) => o.op === op)!.args as Record<string, unknown>;
}

describe('POST /api/documents/[id]/reparse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ops.length = 0;
    mockDocFindUnique.mockResolvedValue({
      id: 'doc-1',
      model: 'claude-opus-4-6',
      rawResponse: raw(),
      page: { id: 'page-1', userId: 'user-1' },
    });
    mockTxDocFind.mockResolvedValue({
      transcription: 'Starý přepis',
      context: 'Ručně upravený kontext',
      model: 'claude-opus-4-6',
      translations: [{ text: 'Starý překlad', model: 'claude-sonnet-4-6' }],
    });
    mockTxVersionFindFirst.mockResolvedValue({ version: 4 });
    mockTranslationFindMany.mockResolvedValue([{ language: 'cs' }]);
    mockTxVersionCreateMany.mockResolvedValue({ count: 3 });
    mockTransaction.mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) =>
      fn(tx),
    );
    mockPageUpdateMany.mockResolvedValue({ count: 1 });
  });

  it('versions the previous content and overwrites it in one transaction', async () => {
    const res = await POST(makeRequest(), routeContext);

    expect(res.status).toBe(200);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(ops.map((o) => o.op)).toEqual([
      'documentVersion.createMany',
      'document.update',
      'translation.upsert',
      'glossary.deleteMany',
      'glossary.createMany',
    ]);
    expect(opArgs('documentVersion.createMany')).toEqual({
      data: [
        // Model, který přepisovaný obsah vytvořil (u překladu model překladu)
        { field: 'transcription', content: 'Starý přepis', version: 5, model: 'claude-opus-4-6' },
        {
          field: 'context',
          content: 'Ručně upravený kontext',
          version: 6,
          model: 'claude-opus-4-6',
        },
        {
          field: 'translation:cs',
          content: 'Starý překlad',
          version: 7,
          model: 'claude-sonnet-4-6',
        },
      ].map((v) => ({ documentId: 'doc-1', source: 'ai_regenerate', ...v })),
    });
  });

  // Vlastní kontext překladu (ruční úprava, placená oprava fix-contexts) reparse
  // nuluje – bez verze by se ztratil.
  it('versions the own context of the translation before clearing it', async () => {
    mockTxDocFind.mockResolvedValue({
      transcription: 'Starý přepis',
      context: 'Ručně upravený kontext',
      translations: [{ text: 'Starý překlad', context: 'Vlastní kontext překladu' }],
    });

    await POST(makeRequest(), routeContext);

    expect(mockTxDocFind.mock.calls[0]![0].select.translations).toEqual({
      where: { language: 'cs' },
      select: { text: true, context: true, model: true },
    });
    const { data } = opArgs('documentVersion.createMany') as {
      data: { field: string; content: string; source: string }[];
    };
    expect(data.map((v) => [v.field, v.content, v.source])).toEqual([
      ['transcription', 'Starý přepis', 'ai_regenerate'],
      ['context', 'Ručně upravený kontext', 'ai_regenerate'],
      ['translation:cs', 'Starý překlad', 'ai_regenerate'],
      ['context:cs', 'Vlastní kontext překladu', 'ai_regenerate'],
    ]);
  });

  it('clears the per-language context and glossary of the translation, like the worker', async () => {
    await POST(makeRequest(), routeContext);

    expect(opArgs('translation.upsert')).toEqual({
      where: { documentId_language: { documentId: 'doc-1', language: 'cs' } },
      // Text překladu se mění → model dokumentu, spotřeba dřívější retranslace pryč
      update: {
        text: 'Nový překlad',
        model: 'claude-opus-4-6',
        inputTokens: null,
        outputTokens: null,
        chargedCredits: null,
        context: null,
        glossaryJson: null,
      },
      create: {
        documentId: 'doc-1',
        language: 'cs',
        text: 'Nový překlad',
        model: 'claude-opus-4-6',
      },
    });
  });

  it('keeps the usage of the translation when its text does not change', async () => {
    mockTxDocFind.mockResolvedValue({
      transcription: 'Starý přepis',
      context: 'Ručně upravený kontext',
      model: 'claude-opus-4-6',
      translations: [{ text: 'Nový překlad', model: 'claude-sonnet-4-6' }],
    });

    await POST(makeRequest(), routeContext);

    expect(opArgs('translation.upsert')['update']).toEqual({
      text: 'Nový překlad',
      context: null,
      glossaryJson: null,
    });
  });

  it('does not touch chargedCredits or usage (reparse costs nothing)', async () => {
    await POST(makeRequest(), routeContext);

    expect(opArgs('document.update')).toEqual({
      where: { id: 'doc-1' },
      data: { transcription: 'Nový přepis', detectedLanguage: 'cs-old', context: 'Nový kontext' },
    });
  });

  it('writes no version when nothing changed', async () => {
    mockTxDocFind.mockResolvedValue({
      transcription: 'Nový přepis',
      context: 'Nový kontext',
      translations: [{ text: 'Nový překlad' }],
    });

    await POST(makeRequest(), routeContext);

    expect(mockTxVersionCreateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['unsupported', 'xx'],
    ['missing', ''],
    ['not a language code', '../../etc'],
  ])('falls back to cs when the stored language is %s', async (_name, translationLanguage) => {
    mockDocFindUnique.mockResolvedValue({
      id: 'doc-1',
      model: null,
      rawResponse: raw({ translationLanguage }),
      page: { id: 'page-1', userId: 'user-1' },
    });

    await POST(makeRequest(), routeContext);

    expect(opArgs('translation.upsert')['where']).toEqual({
      documentId_language: { documentId: 'doc-1', language: 'cs' },
    });
  });

  it('writes into the translation stored by the OCR job when the model reports another language', async () => {
    // Worker uložil překlad pod jazykem jobu (de); model ohlásil nepodporované „de-DE“.
    mockTranslationFindMany.mockResolvedValue([{ language: 'de' }, { language: 'cs' }]);
    mockDocFindUnique.mockResolvedValue({
      id: 'doc-1',
      model: null,
      rawResponse: raw({ translationLanguage: 'de-DE' }),
      page: { id: 'page-1', userId: 'user-1' },
    });

    await POST(makeRequest(), routeContext);

    expect(opArgs('translation.upsert')['where']).toEqual({
      documentId_language: { documentId: 'doc-1', language: 'de' },
    });
  });

  it('keeps a supported non-default language', async () => {
    mockTranslationFindMany.mockResolvedValue([]);
    mockDocFindUnique.mockResolvedValue({
      id: 'doc-1',
      model: null,
      rawResponse: raw({ translationLanguage: 'de' }),
      page: { id: 'page-1', userId: 'user-1' },
    });

    await POST(makeRequest(), routeContext);

    expect(mockTxDocFind.mock.calls[0]![0].select.translations.where).toEqual({ language: 'de' });
    expect(opArgs('translation.upsert')['where']).toEqual({
      documentId_language: { documentId: 'doc-1', language: 'de' },
    });
  });

  it('retries the whole transaction when the version number collides (P2002)', async () => {
    mockTxVersionCreateMany
      .mockRejectedValueOnce(Object.assign(new Error('Unique constraint'), { code: 'P2002' }))
      .mockResolvedValueOnce({ count: 3 });

    const res = await POST(makeRequest(), routeContext);

    expect(res.status).toBe(200);
    expect(mockTransaction).toHaveBeenCalledTimes(2);
  });

  it('does not un-archive a page archived in the meantime', async () => {
    await POST(makeRequest(), routeContext);

    expect(mockPageUpdateMany).toHaveBeenCalledWith({
      where: { id: 'page-1', status: { not: 'archived' } },
      data: { status: 'done', errorMessage: null },
    });
  });

  it('returns a localized 422 without parser details and writes nothing', async () => {
    mockDocFindUnique.mockResolvedValue({
      id: 'doc-1',
      model: null,
      rawResponse: 'tohle není JSON – tajný obsah cizí stránky',
      page: { id: 'page-1', userId: 'user-1' },
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await POST(makeRequest(), routeContext);
    errorSpy.mockRestore();

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: cs.api.reparseFailed });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('returns 404 for a document of another user', async () => {
    mockDocFindUnique.mockResolvedValue({
      id: 'doc-1',
      rawResponse: raw(),
      page: { id: 'page-1', userId: 'someone-else' },
    });

    const res = await POST(makeRequest(), routeContext);

    expect(res.status).toBe(404);
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});
