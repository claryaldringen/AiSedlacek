import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Mocks ────────────────────────────────────────────────

const mockFindUnique = vi.fn();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();
const mockUpsert = vi.fn();
const mockTranslationUpdate = vi.fn();

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    document: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
      delete: (...args: unknown[]) => mockDelete(...args),
    },
    translation: {
      upsert: (...args: unknown[]) => mockUpsert(...args),
      update: (...args: unknown[]) => mockTranslationUpdate(...args),
    },
  },
}));

const mockCreateVersion = vi.fn();
vi.mock('@/lib/infrastructure/versioning', () => ({
  createVersion: (...args: unknown[]) => mockCreateVersion(...args),
}));

vi.mock('@/lib/auth', () => ({
  requireUserId: vi.fn().mockResolvedValue('test-user-id'),
}));

vi.mock('next-auth', () => ({
  default: vi.fn(() => ({
    handlers: {},
    signIn: vi.fn(),
    signOut: vi.fn(),
    auth: vi.fn(),
  })),
}));

vi.mock('@auth/prisma-adapter', () => ({
  PrismaAdapter: vi.fn(),
}));

// ── Helpers ──────────────────────────────────────────────

const routeContext = { params: Promise.resolve({ id: 'doc-1' }) };

// Hlavička x-locale simuluje český frontend – API podle ní volí jazyk hlášek.
const CS_LOCALE = { 'x-locale': 'cs' };

function makeGetRequest(): NextRequest {
  return new NextRequest('http://localhost/api/documents/doc-1', {
    method: 'GET',
    headers: CS_LOCALE,
  });
}

function makePatchRequest(body: unknown): NextRequest {
  return new NextRequest(
    new Request('http://localhost/api/documents/doc-1', {
      method: 'PATCH',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...CS_LOCALE },
    }),
  );
}

const FAKE_DOC = {
  id: 'doc-1',
  transcription: 'Starý text',
  context: 'Kontext dokumentu',
  translations: [{ language: 'cs', text: 'Český překlad' }],
  glossary: [{ term: 'slovo', definition: 'význam' }],
  page: { userId: 'test-user-id' },
};

// ── Import route handlers (after mocks) ──────────────────

import { GET, PATCH } from '@/app/api/documents/[id]/route';

// ── GET Tests ────────────────────────────────────────────

describe('GET /api/documents/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns document with translations and glossary', async () => {
    mockFindUnique.mockResolvedValue(FAKE_DOC);

    const res = await GET(makeGetRequest(), routeContext);

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.id).toBe('doc-1');
    expect(json.transcription).toBe('Starý text');

    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { id: 'doc-1' },
      omit: { rawResponse: true },
      include: {
        translations: true,
        glossary: true,
        page: {
          select: { id: true, userId: true, isPublic: true, status: true, collectionId: true },
        },
      },
    });
  });

  it('returns 404 when document not found', async () => {
    mockFindUnique.mockResolvedValue(null);

    const res = await GET(makeGetRequest(), routeContext);

    expect(res.status).toBe(404);
    const json = await res.json();
    expect(json.error).toBe('Dokument nenalezen');
  });
});

// ── PATCH Tests ──────────────────────────────────────────

describe('PATCH /api/documents/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateVersion.mockResolvedValue(undefined);
    mockUpdate.mockResolvedValue({});
    mockUpsert.mockResolvedValue({});
  });

  it('updates transcription and calls createVersion with old value before updating', async () => {
    // First findUnique: fetch current state for versioning and ownership check
    mockFindUnique.mockResolvedValueOnce(FAKE_DOC);
    // Second findUnique: fetch updated document to return
    const updatedDoc = { ...FAKE_DOC, transcription: 'Nový text' };
    mockFindUnique.mockResolvedValueOnce(updatedDoc);

    const res = await PATCH(makePatchRequest({ transcription: 'Nový text' }), routeContext);

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.transcription).toBe('Nový text');

    // createVersion should be called with old transcription
    expect(mockCreateVersion).toHaveBeenCalledWith(
      'doc-1',
      'transcription',
      'Starý text',
      'manual_edit',
    );

    // createVersion must be called before document.update
    const versionCallOrder = mockCreateVersion.mock.invocationCallOrder[0]!;
    const updateCallOrder = mockUpdate.mock.invocationCallOrder[0]!;
    expect(versionCallOrder).toBeLessThan(updateCallOrder);
  });

  it('returns 404 when document not found', async () => {
    mockFindUnique.mockResolvedValue(null);

    const res = await PATCH(makePatchRequest({ transcription: 'Nový text' }), routeContext);

    expect(res.status).toBe(404);
    const json = await res.json();
    expect(json.error).toBe('Dokument nenalezen');
  });

  it('returns 400 on invalid JSON body', async () => {
    const req = new NextRequest(
      new Request('http://localhost/api/documents/doc-1', {
        method: 'PATCH',
        body: 'not json{{{',
        headers: { 'Content-Type': 'application/json', ...CS_LOCALE },
      }),
    );

    const res = await PATCH(req, routeContext);

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe('Neplatný JSON');
  });

  it('does not call createVersion or update when transcription is unchanged', async () => {
    mockFindUnique.mockResolvedValueOnce(FAKE_DOC);
    mockFindUnique.mockResolvedValueOnce(FAKE_DOC);

    const res = await PATCH(makePatchRequest({ transcription: 'Starý text' }), routeContext);

    expect(res.status).toBe(200);
    expect(mockCreateVersion).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('upserts translation when translation and translationLanguage are provided', async () => {
    mockFindUnique.mockResolvedValueOnce(FAKE_DOC);
    mockFindUnique.mockResolvedValueOnce(FAKE_DOC);

    const res = await PATCH(
      makePatchRequest({ translation: 'Nový překlad', translationLanguage: 'cs' }),
      routeContext,
    );

    expect(res.status).toBe(200);

    // Should version the old translation first
    expect(mockCreateVersion).toHaveBeenCalledWith(
      'doc-1',
      'translation:cs',
      'Český překlad',
      'manual_edit',
    );

    expect(mockUpsert).toHaveBeenCalledWith({
      where: { documentId_language: { documentId: 'doc-1', language: 'cs' } },
      update: { text: 'Nový překlad' },
      create: { documentId: 'doc-1', language: 'cs', text: 'Nový překlad' },
    });
  });

  it('versions context field when context changes', async () => {
    mockFindUnique.mockResolvedValueOnce(FAKE_DOC);
    mockFindUnique.mockResolvedValueOnce({ ...FAKE_DOC, context: 'Nový kontext' });

    const res = await PATCH(makePatchRequest({ context: 'Nový kontext' }), routeContext);

    expect(res.status).toBe(200);

    expect(mockCreateVersion).toHaveBeenCalledWith(
      'doc-1',
      'context',
      'Kontext dokumentu',
      'manual_edit',
    );

    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 'doc-1' },
      data: { context: 'Nový kontext' },
      select: { id: true },
    });
  });

  // Kontext se zapisuje tam, odkud ho UI zobrazuje: překlad s vlastním kontextem
  // (vzniká překladem dokumentu do dalšího jazyka) ukazuje Translation.context.
  describe('kontext překladu (contextLanguage)', () => {
    const DOC = {
      ...FAKE_DOC,
      translations: [
        { language: 'cs', text: 'Český překlad', context: null },
        { language: 'en', text: 'English translation', context: 'Own English context' },
      ],
    };

    beforeEach(() => {
      mockFindUnique.mockResolvedValue(DOC);
      mockTranslationUpdate.mockResolvedValue({});
    });

    it('překlad s vlastním kontextem: zapíše se do překladu s verzí context:<jazyk>', async () => {
      const res = await PATCH(
        makePatchRequest({ context: 'Fixed English context', contextLanguage: 'en' }),
        routeContext,
      );

      expect(res.status).toBe(200);
      expect(mockCreateVersion.mock.calls).toEqual([
        ['doc-1', 'context:en', 'Own English context', 'manual_edit'],
      ]);
      expect(mockTranslationUpdate).toHaveBeenCalledWith({
        where: { documentId_language: { documentId: 'doc-1', language: 'en' } },
        data: { context: 'Fixed English context' },
        select: { id: true },
      });
      // Kontext dokumentu (ani jeho updatedAt, podle kterého CLI hlídá konflikt) se nemění
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('překlad bez vlastního kontextu: zapíše se do kontextu dokumentu jako dřív', async () => {
      await PATCH(
        makePatchRequest({ context: 'Nový kontext', contextLanguage: 'cs' }),
        routeContext,
      );

      expect(mockCreateVersion.mock.calls).toEqual([
        ['doc-1', 'context', 'Kontext dokumentu', 'manual_edit'],
      ]);
      expect(mockUpdate.mock.calls[0]![0].data).toEqual({ context: 'Nový kontext' });
      expect(mockTranslationUpdate).not.toHaveBeenCalled();
    });

    it.each([
      ['bez contextLanguage (CLI)', { context: 'Nový kontext' }],
      ['jazyk, který dokument nemá', { context: 'Nový kontext', contextLanguage: 'de' }],
    ])('%s: kontext dokumentu, překlady beze změny', async (_name, body) => {
      await PATCH(makePatchRequest(body), routeContext);

      expect(mockCreateVersion.mock.calls).toEqual([
        ['doc-1', 'context', 'Kontext dokumentu', 'manual_edit'],
      ]);
      expect(mockUpdate.mock.calls[0]![0].data).toEqual({ context: 'Nový kontext' });
      expect(mockTranslationUpdate).not.toHaveBeenCalled();
    });

    it('stejný text jako vlastní kontext překladu: nic se nezapíše ani neverzuje', async () => {
      await PATCH(
        makePatchRequest({ context: 'Own English context', contextLanguage: 'en' }),
        routeContext,
      );

      expect(mockCreateVersion).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockTranslationUpdate).not.toHaveBeenCalled();
    });

    // Prázdný vlastní kontext = překlad vlastní kontext nemá a zobrazuje kontext
    // dokumentu (pravidlo zobrazení `||`). Vyprázdnění z editoru proto vlastní
    // kontext ruší; předchozí text zůstane ve verzi context:<jazyk>.
    it('vyprázdnění vlastního kontextu: uloží prázdný s verzí předchozího textu', async () => {
      await PATCH(makePatchRequest({ context: '', contextLanguage: 'en' }), routeContext);

      expect(mockCreateVersion.mock.calls).toEqual([
        ['doc-1', 'context:en', 'Own English context', 'manual_edit'],
      ]);
      expect(mockTranslationUpdate.mock.calls[0]![0].data).toEqual({ context: '' });
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('po vyprázdnění (vlastní kontext prázdný): běžná editace jde do kontextu dokumentu', async () => {
      mockFindUnique.mockResolvedValue({
        ...DOC,
        translations: [{ language: 'en', text: 'English translation', context: '' }],
      });

      await PATCH(
        makePatchRequest({ context: 'Nový kontext', contextLanguage: 'en' }),
        routeContext,
      );

      expect(mockCreateVersion.mock.calls).toEqual([
        ['doc-1', 'context', 'Kontext dokumentu', 'manual_edit'],
      ]);
      expect(mockUpdate.mock.calls[0]![0].data).toEqual({ context: 'Nový kontext' });
      expect(mockTranslationUpdate).not.toHaveBeenCalled();
    });

    describe("výslovný cíl contextTarget: 'translation' (obnova verze context:<jazyk>)", () => {
      it.each([[''], [null]])(
        'překlad s prázdným vlastním kontextem (%j): zapíše do překladu, ne do dokumentu',
        async (context) => {
          mockFindUnique.mockResolvedValue({
            ...DOC,
            translations: [{ language: 'en', text: 'English translation', context }],
          });

          const res = await PATCH(
            makePatchRequest({
              context: 'Restored English context',
              contextLanguage: 'en',
              contextTarget: 'translation',
            }),
            routeContext,
          );

          expect(res.status).toBe(200);
          expect(mockTranslationUpdate).toHaveBeenCalledWith({
            where: { documentId_language: { documentId: 'doc-1', language: 'en' } },
            data: { context: 'Restored English context' },
            select: { id: true },
          });
          // Kontext dokumentu se nemění; prázdný předchozí kontext se neverzuje
          expect(mockUpdate).not.toHaveBeenCalled();
          expect(mockCreateVersion).not.toHaveBeenCalled();
        },
      );

      it('překlad s vlastním kontextem: přepíše ho s verzí', async () => {
        await PATCH(
          makePatchRequest({
            context: 'Restored English context',
            contextLanguage: 'en',
            contextTarget: 'translation',
          }),
          routeContext,
        );

        expect(mockCreateVersion.mock.calls).toEqual([
          ['doc-1', 'context:en', 'Own English context', 'manual_edit'],
        ]);
        expect(mockTranslationUpdate.mock.calls[0]![0].data).toEqual({
          context: 'Restored English context',
        });
      });

      it('překlad v tom jazyce už neexistuje: 409, nic se nezapíše (ani do dokumentu)', async () => {
        const res = await PATCH(
          makePatchRequest({
            context: 'Wiederhergestellter Kontext',
            contextLanguage: 'de',
            contextTarget: 'translation',
            // Ani jiné pole z téhož požadavku
            transcription: 'Nový přepis',
          }),
          routeContext,
        );

        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: 'Překlad v tomto jazyce už dokument nemá – kontext nebylo kam obnovit',
        });
        expect(mockCreateVersion).not.toHaveBeenCalled();
        expect(mockUpdate).not.toHaveBeenCalled();
        expect(mockTranslationUpdate).not.toHaveBeenCalled();
      });

      it.each([
        ['neznámá hodnota', { context: 'x', contextLanguage: 'en', contextTarget: 'document' }],
        ['bez contextLanguage', { context: 'x', contextTarget: 'translation' }],
        ['bez context', { contextLanguage: 'en', contextTarget: 'translation' }],
      ])('%s: 400, nic se neuloží', async (_name, body) => {
        const res = await PATCH(makePatchRequest(body), routeContext);

        expect(res.status).toBe(400);
        expect(mockCreateVersion).not.toHaveBeenCalled();
        expect(mockUpdate).not.toHaveBeenCalled();
        expect(mockTranslationUpdate).not.toHaveBeenCalled();
      });
    });

    it('contextLanguage jiného typu než string: 400, nic se neuloží', async () => {
      const res = await PATCH(
        makePatchRequest({ context: 'Nový kontext', contextLanguage: 42 }),
        routeContext,
      );

      expect(res.status).toBe(400);
      expect(mockCreateVersion).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockTranslationUpdate).not.toHaveBeenCalled();
    });
  });

  it('never reads rawResponse – neither in the pre-read nor in the returned re-read', async () => {
    // rawResponse u dávek obsahuje celý batch JSONL (i výstup cizích stránek).
    mockFindUnique.mockResolvedValueOnce(FAKE_DOC);
    mockFindUnique.mockResolvedValueOnce({ ...FAKE_DOC, transcription: 'Nový text' });

    const res = await PATCH(makePatchRequest({ transcription: 'Nový text' }), routeContext);

    expect(res.status).toBe(200);
    expect(mockFindUnique).toHaveBeenCalledTimes(2);
    const [preRead, reRead] = mockFindUnique.mock.calls.map((c) => c[0]);
    expect(preRead).toMatchObject({ where: { id: 'doc-1' }, omit: { rawResponse: true } });
    expect(reRead).toMatchObject({ where: { id: 'doc-1' }, omit: { rawResponse: true } });
  });
});

// ── DELETE ────────────────────────────────────────────────

describe('DELETE /api/documents/[id]', () => {
  it('není exportovaný – Document se nikdy nemaže (Next vrátí 405)', async () => {
    const route = await import('@/app/api/documents/[id]/route');

    expect('DELETE' in route).toBe(false);
  });
});
