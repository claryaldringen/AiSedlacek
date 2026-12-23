/**
 * Charakterizace reparse: výsledný STAV dokumentu, překladů, glosáře a verzí po
 * `POST /api/documents/[id]/reparse`. Prisma je nahrazená úložištěm v paměti,
 * takže test nezávisí na tom, jakými dotazy se ke stavu dojde (pořadí operací,
 * select × include, vnořený zápis glosáře × createMany) – jen na výsledku.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, unknown>;
interface Store {
  document: Row;
  translations: Row[];
  glossary: Row[];
  versions: Row[];
}

const fake = vi.hoisted(() => {
  const state = {
    store: null as unknown as Store,
    /** Kolik dalších zápisů verzí narazí na souběžný zápis (P2002). */
    collisions: 0,
    transactions: 0,
    ownerId: 'user-1',
    pageUpdates: [] as unknown[],
  };
  // Verze zapsané „jiným procesem“ – přežijí rollback naší transakce.
  let concurrent: Row[] = [];
  const p2002 = (): Error =>
    Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

  type TranslationsQuery = { where?: { language: string } };
  const tx = {
    document: {
      findUniqueOrThrow: async (args: {
        select?: { translations?: TranslationsQuery };
        include?: { translations?: TranslationsQuery };
      }): Promise<Row> => {
        const where = (args.select?.translations ?? args.include?.translations)?.where;
        return structuredClone({
          ...state.store.document,
          translations: state.store.translations.filter(
            (t) => !where || t['language'] === where.language,
          ),
        });
      },
      update: async ({ data }: { data: Row }): Promise<Row> => {
        const { glossary, ...rest } = data as Row & { glossary?: { create: Row[] } };
        Object.assign(state.store.document, rest);
        if (glossary) state.store.glossary.push(...glossary.create);
        return {};
      },
    },
    documentVersion: {
      findFirst: async (): Promise<{ version: number } | null> => {
        const versions = state.store.versions.map((v) => v['version'] as number);
        return versions.length > 0 ? { version: Math.max(...versions) } : null;
      },
      createMany: async ({ data }: { data: Row[] }): Promise<{ count: number }> => {
        if (state.collisions > 0) {
          state.collisions--;
          concurrent.push({
            documentId: data[0]!['documentId'],
            version: data[0]!['version'],
            field: 'translation:en',
            content: 'souběžná ruční úprava',
            source: 'manual_edit',
          });
          throw p2002();
        }
        state.store.versions.push(...data);
        return { count: data.length };
      },
    },
    translation: {
      upsert: async (args: {
        where: { documentId_language: { language: string } };
        update: Row;
        create: Row;
      }): Promise<Row> => {
        const { language } = args.where.documentId_language;
        const existing = state.store.translations.find((t) => t['language'] === language);
        if (existing) Object.assign(existing, args.update);
        else state.store.translations.push({ ...args.create });
        return {};
      },
    },
    glossaryEntry: {
      deleteMany: async (): Promise<{ count: number }> => {
        state.store.glossary = [];
        return { count: 0 };
      },
      createMany: async ({ data }: { data: Row[] }): Promise<{ count: number }> => {
        state.store.glossary.push(...data);
        return { count: data.length };
      },
    },
  };

  const prisma = {
    // Dotazy routy mimo transakci
    document: {
      findUnique: async (): Promise<Row> => ({
        ...structuredClone(state.store.document),
        page: { id: 'page-1', userId: state.ownerId },
      }),
    },
    translation: {
      // Od nejstaršího – pořadí v úložišti je pořadí vzniku
      findMany: async (): Promise<Row[]> =>
        state.store.translations.map((t) => ({ language: t['language'] })),
    },
    page: {
      updateMany: async (args: unknown): Promise<{ count: number }> => {
        state.pageUpdates.push(args);
        return { count: 1 };
      },
    },
    $transaction: async (fn: (client: typeof tx) => Promise<unknown>): Promise<unknown> => {
      state.transactions++;
      const snapshot = structuredClone(state.store);
      try {
        return await fn(tx);
      } catch (e) {
        state.store = snapshot;
        state.store.versions.push(...concurrent);
        concurrent = [];
        throw e;
      }
    },
  };
  return { state, prisma };
});

vi.mock('@/lib/infrastructure/db', () => ({ prisma: fake.prisma }));
vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: vi.fn().mockResolvedValue({ userId: 'user-1' }),
}));

import { POST } from '@/app/api/documents/[id]/reparse/route';
import { resultCharges } from '@/lib/pricing';

// ── Výchozí stav ─────────────────────────────────────────────

const parsed = {
  transcription: 'nový přepis',
  detectedLanguage: 'cs-old',
  translation: 'nový překlad',
  translationLanguage: 'cs',
  context: 'nový kontext',
  glossary: [
    { term: 'purkmistr', definition: 'starosta' },
    { term: 'rychtář', definition: 'soudce' },
  ],
};

function initialStore(raw: Partial<typeof parsed> = {}): Store {
  return {
    document: {
      id: 'doc-1',
      transcription: 'starý přepis',
      detectedLanguage: 'la',
      context: 'starý kontext',
      rawResponse: JSON.stringify({ ...parsed, ...raw }),
      model: 'claude-starý',
      inputTokens: 11,
      outputTokens: 22,
      processingTimeMs: 33,
      batchId: 'starý-job',
      chargedCredits: 444,
    },
    translations: [
      {
        documentId: 'doc-1',
        language: 'cs',
        text: 'starý překlad',
        model: 'claude-sonnet-starý',
        inputTokens: 5,
        outputTokens: 6,
        chargedCredits: 77,
        context: null,
        glossaryJson: null,
      },
      {
        documentId: 'doc-1',
        language: 'en',
        text: 'old translation',
        model: 'claude-sonnet-starý',
        inputTokens: 7,
        outputTokens: 8,
        chargedCredits: 88,
        context: 'English context',
        glossaryJson: '[{"term":"old","definition":"term"}]',
      },
    ],
    glossary: [{ documentId: 'doc-1', term: 'starý', definition: 'termín' }],
    versions: [1, 2, 3, 4].map((version) => ({
      documentId: 'doc-1',
      version,
      field: 'transcription',
      content: `verze ${version}`,
      source: 'manual_edit',
    })),
  };
}

/** Nastaví výchozí stav; `raw` přepisuje pole uloženého výstupu modelu. */
function given(raw: Partial<typeof parsed> = {}): Store {
  fake.state.store = initialStore(raw);
  return initialStore(raw);
}

function reparse(): Promise<Response> {
  return POST(
    new NextRequest('http://localhost/api/documents/doc-1/reparse', {
      method: 'POST',
      headers: { 'x-locale': 'cs' },
    }),
    { params: Promise.resolve({ id: 'doc-1' }) },
  );
}

/** Verze přidané k výchozím čtyřem jako [číslo, pole, obsah, zdroj, model]. */
function newVersions(): unknown[][] {
  return fake.state.store.versions
    .filter((v) => (v['version'] as number) > 4)
    .map((v) => [v['version'], v['field'], v['content'], v['source'], v['model']]);
}

function translation(language: string): Row | undefined {
  return fake.state.store.translations.find((t) => t['language'] === language);
}

function glossary(): unknown[] {
  return fake.state.store.glossary.map((g) => ({ term: g['term'], definition: g['definition'] }));
}

const NEW_GLOSSARY = [
  { term: 'purkmistr', definition: 'starosta' },
  { term: 'rychtář', definition: 'soudce' },
];

const SAME_CONTENT = {
  transcription: 'starý přepis',
  context: 'starý kontext',
  translation: 'starý překlad',
};

beforeEach(() => {
  given();
  fake.state.collisions = 0;
  fake.state.transactions = 0;
  fake.state.ownerId = 'user-1';
  fake.state.pageUpdates = [];
});

describe('POST /api/documents/[id]/reparse – výsledný stav (charakterizace)', () => {
  it('změna všeho: předchozí hodnoty jako verze s modelem, který je vytvořil, obsah přepsaný, metadata a účtování dokumentu beze změny', async () => {
    const before = given();

    const res = await reparse();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, reparsed: true });
    expect(fake.state.transactions).toBe(1);
    expect(fake.state.store.versions.slice(0, 4)).toEqual(before.versions);
    expect(newVersions()).toEqual([
      [5, 'transcription', 'starý přepis', 'ai_regenerate', 'claude-starý'],
      [6, 'context', 'starý kontext', 'ai_regenerate', 'claude-starý'],
      [7, 'translation:cs', 'starý překlad', 'ai_regenerate', 'claude-sonnet-starý'],
    ]);
    // rawResponse, model, tokeny, čas, batchId ani chargedCredits se nemění
    expect(fake.state.store.document).toEqual({
      ...before.document,
      transcription: 'nový přepis',
      detectedLanguage: 'cs-old',
      context: 'nový kontext',
    });
    // Text překladu teď pochází z OCR odpovědi dokumentu: model dokumentu,
    // tokeny a odečet dřívější retranslace se u něj už neukazují
    expect(translation('cs')).toEqual({
      ...before.translations[0],
      text: 'nový překlad',
      model: 'claude-starý',
      inputTokens: null,
      outputTokens: null,
      chargedCredits: null,
      context: null,
      glossaryJson: null,
    });
    expect(translation('en')).toEqual(before.translations[1]);
    expect(glossary()).toEqual(NEW_GLOSSARY);
    expect(fake.state.pageUpdates).toEqual([
      {
        where: { id: 'page-1', status: { not: 'archived' } },
        data: { status: 'done', errorMessage: null },
      },
    ]);
  });

  it('beze změny obsahu: žádná verze, glosář se přesto nahradí', async () => {
    const before = given(SAME_CONTENT);

    await reparse();

    expect(newVersions()).toEqual([]);
    expect(fake.state.store.versions).toHaveLength(4);
    expect(fake.state.store.document).toEqual({ ...before.document, detectedLanguage: 'cs-old' });
    expect(translation('cs')).toEqual(before.translations[0]);
    expect(glossary()).toEqual(NEW_GLOSSARY);
  });

  it('změna jen přepisu: jediná verze', async () => {
    given({ context: 'starý kontext', translation: 'starý překlad' });

    await reparse();

    expect(newVersions()).toEqual([
      [5, 'transcription', 'starý přepis', 'ai_regenerate', 'claude-starý'],
    ]);
  });

  it('změna jen překladu: jediná verze translation:<jazyk>', async () => {
    given({ transcription: 'starý přepis', context: 'starý kontext' });

    await reparse();

    expect(newVersions()).toEqual([
      [5, 'translation:cs', 'starý překlad', 'ai_regenerate', 'claude-sonnet-starý'],
    ]);
    expect(translation('cs')).toMatchObject({ text: 'nový překlad' });
  });

  it('přepsaný překlad: UI u něj neukáže cenu retranslace ani odhad, cena OCR zůstává', async () => {
    const charges = (): ReturnType<typeof resultCharges> => {
      const doc = fake.state.store.document;
      const tr = translation('cs')!;
      return resultCharges(
        {
          chargedCredits: doc['chargedCredits'] as number | null,
          model: doc['model'] as string | null,
          inputTokens: doc['inputTokens'] as number | null,
          outputTokens: doc['outputTokens'] as number | null,
          translationChargedCredits: tr['chargedCredits'] as number | null,
          translationModel: tr['model'] as string | null,
          translationInputTokens: tr['inputTokens'] as number | null,
          translationOutputTokens: tr['outputTokens'] as number | null,
        },
        false,
      );
    };
    expect(charges().translation).toMatchObject({ credits: 77, estimated: false });

    await reparse();

    expect(charges().translation).toBeNull();
    expect(charges().ocr).toMatchObject({ credits: 444, estimated: false });
    expect(charges().total).toMatchObject({ credits: 444, estimated: false });
  });

  it('nezměněný text překladu: cena retranslace u něj zůstává', async () => {
    const before = given({ translation: 'starý překlad' });

    await reparse();

    expect(translation('cs')).toEqual(before.translations[0]);
  });

  it('překlad s vlastním kontextem: kontext jde do verze context:<jazyk> i při nezměněném textu a nuluje se', async () => {
    given(SAME_CONTENT);
    Object.assign(translation('cs')!, {
      context: 'vlastní kontext překladu',
      glossaryJson: '[{"term":"a","definition":"b"}]',
    });

    await reparse();

    expect(newVersions()).toEqual([
      [5, 'context:cs', 'vlastní kontext překladu', 'ai_regenerate', 'claude-sonnet-starý'],
    ]);
    expect(translation('cs')).toMatchObject({ context: null, glossaryJson: null });
  });

  it('vlastní kontext i změna všeho: čtyři navazující verze v pořadí přepis, kontext, překlad, kontext překladu', async () => {
    Object.assign(translation('cs')!, { context: 'vlastní kontext překladu' });

    await reparse();

    expect(newVersions().map((v) => [v[0], v[1]])).toEqual([
      [5, 'transcription'],
      [6, 'context'],
      [7, 'translation:cs'],
      [8, 'context:cs'],
    ]);
  });

  it('nový jazyk (dokument bez překladů): překlad se založí s textem a modelem dokumentu', async () => {
    given({ translationLanguage: 'de' });
    fake.state.store.translations = [];

    await reparse();

    expect(newVersions()).toEqual([
      [5, 'transcription', 'starý přepis', 'ai_regenerate', 'claude-starý'],
      [6, 'context', 'starý kontext', 'ai_regenerate', 'claude-starý'],
    ]);
    expect(fake.state.store.translations).toEqual([
      { documentId: 'doc-1', language: 'de', text: 'nový překlad', model: 'claude-starý' },
    ]);
  });

  it('ohlášený jazyk, který dokument má: přepíše jeho překlad, ostatní zůstanou bez verze', async () => {
    const before = given({ translationLanguage: 'en' });

    await reparse();

    expect(newVersions().map((v) => [v[1], v[2]])).toEqual([
      ['transcription', 'starý přepis'],
      ['context', 'starý kontext'],
      ['translation:en', 'old translation'],
      ['context:en', 'English context'],
    ]);
    expect(translation('en')).toMatchObject({
      text: 'nový překlad',
      context: null,
      glossaryJson: null,
    });
    expect(translation('cs')).toEqual(before.translations[0]);
  });

  it('ohlášený jazyk, který dokument nemá: přepíše nejstarší překlad, nový jazyk nezaloží', async () => {
    const before = given({ translationLanguage: 'de' });

    await reparse();

    expect(fake.state.store.translations.map((t) => t['language'])).toEqual(['cs', 'en']);
    expect(translation('cs')).toMatchObject({ text: 'nový překlad' });
    expect(translation('en')).toEqual(before.translations[1]);
  });

  it('prázdný předchozí kontext dokumentu se jako verze neukládá', async () => {
    given({ transcription: 'starý přepis', translation: 'starý překlad' });
    fake.state.store.document['context'] = '';

    await reparse();

    expect(newVersions()).toEqual([]);
    expect(fake.state.store.document['context']).toBe('nový kontext');
  });

  it('dokument bez modelu: verze přepisu a kontextu bez modelu, verze překladu s modelem překladu', async () => {
    fake.state.store.document['model'] = null;

    await reparse();

    expect(newVersions().map((v) => v[4])).toEqual([undefined, undefined, 'claude-sonnet-starý']);
  });

  it('překlad bez modelu: verze překladu i jeho kontextu nese model dokumentu', async () => {
    Object.assign(translation('cs')!, { model: null, context: 'vlastní kontext překladu' });

    await reparse();

    expect(newVersions().map((v) => [v[1], v[4]])).toEqual([
      ['transcription', 'claude-starý'],
      ['context', 'claude-starý'],
      ['translation:cs', 'claude-starý'],
      ['context:cs', 'claude-starý'],
    ]);
  });

  it('dokument bez verzí: číslování začíná od 1', async () => {
    fake.state.store.versions = [];

    await reparse();

    expect(fake.state.store.versions.map((v) => v['version'])).toEqual([1, 2, 3]);
  });

  it('prázdný glosář výsledku: starý glosář se odstraní', async () => {
    given({ glossary: [] });

    await reparse();

    expect(glossary()).toEqual([]);
  });

  it('kolize čísla verze: transakce se zopakuje a čísla navážou za souběžnou verzi', async () => {
    fake.state.collisions = 1;

    const res = await reparse();

    expect(res.status).toBe(200);
    expect(fake.state.transactions).toBe(2);
    expect(newVersions()).toEqual([
      [5, 'translation:en', 'souběžná ruční úprava', 'manual_edit', undefined],
      [6, 'transcription', 'starý přepis', 'ai_regenerate', 'claude-starý'],
      [7, 'context', 'starý kontext', 'ai_regenerate', 'claude-starý'],
      [8, 'translation:cs', 'starý překlad', 'ai_regenerate', 'claude-sonnet-starý'],
    ]);
  });

  it('opakovaná kolize: po pěti pokusech chybu propustí, obsah zůstane beze změny a stránka se neoznačí', async () => {
    fake.state.collisions = 99;
    const before = given();

    await expect(reparse()).rejects.toMatchObject({ code: 'P2002' });

    expect(fake.state.transactions).toBe(5);
    expect(fake.state.store.document).toEqual(before.document);
    expect(fake.state.store.translations).toEqual(before.translations);
    expect(fake.state.store.glossary).toEqual(before.glossary);
    expect(fake.state.pageUpdates).toEqual([]);
  });

  it('cizí dokument: 404 a nic se nezapíše', async () => {
    fake.state.ownerId = 'někdo-jiný';
    const before = given();

    const res = await reparse();

    expect(res.status).toBe(404);
    expect(fake.state.transactions).toBe(0);
    expect(fake.state.store).toEqual(before);
  });
});
