/**
 * Charakterizace `regenerateDocumentResult`: výsledný STAV dokumentu, překladů,
 * glosáře a verzí po zápisu regenerace. Prisma je nahrazená úložištěm v paměti,
 * takže test nezávisí na tom, jakými dotazy se ke stavu dojde (pořadí operací,
 * select × include, vnořený zápis glosáře × createMany) – jen na výsledku.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

vi.mock('@ai-sedlacek/db', () => ({ prisma: fake.prisma }));
vi.mock('@ai-sedlacek/db/versioning', () => ({ createVersion: vi.fn() }));
vi.mock('../lib/storage', () => ({ getStorage: () => ({ read: vi.fn() }) }));

import { regenerateDocumentResult } from '../lib/processing-helpers';

// ── Výchozí stav ─────────────────────────────────────────────

function initialStore(): Store {
  return {
    document: {
      id: 'doc-1',
      transcription: 'starý přepis',
      detectedLanguage: 'la',
      context: 'starý kontext',
      rawResponse: 'stará odpověď',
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

const result = {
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

const metadata = {
  model: 'claude-nový',
  inputTokens: 1000,
  outputTokens: 500,
  processingTimeMs: 1234,
  chargedCredits: 16_100,
};

function regenerate(
  overrides: Partial<typeof result> = {},
  language = 'cs',
  meta: Partial<typeof metadata> & { chargedCredits?: number | null } = {},
): Promise<{ id: string }> {
  return regenerateDocumentResult(
    'doc-1',
    { ...result, ...overrides },
    'nová odpověď',
    { ...metadata, ...meta },
    language,
    'job-1',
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

const NEW_DOCUMENT = {
  id: 'doc-1',
  transcription: 'nový přepis',
  detectedLanguage: 'cs-old',
  context: 'nový kontext',
  rawResponse: 'nová odpověď',
  model: 'claude-nový',
  inputTokens: 1000,
  outputTokens: 500,
  processingTimeMs: 1234,
  batchId: 'job-1',
  chargedCredits: 16_100,
};

const NEW_GLOSSARY = [
  { term: 'purkmistr', definition: 'starosta' },
  { term: 'rychtář', definition: 'soudce' },
];

function glossary(): unknown[] {
  return fake.state.store.glossary.map((g) => ({ term: g['term'], definition: g['definition'] }));
}

beforeEach(() => {
  fake.state.store = initialStore();
  fake.state.collisions = 0;
  fake.state.transactions = 0;
});

describe('regenerateDocumentResult – výsledný stav (charakterizace)', () => {
  it('změna všeho: předchozí hodnoty jako verze s modelem, který je vytvořil, dokument, překlad a glosář přepsané', async () => {
    const before = initialStore();

    expect(await regenerate()).toEqual({ id: 'doc-1' });

    expect(fake.state.transactions).toBe(1);
    expect(fake.state.store.versions.slice(0, 4)).toEqual(before.versions);
    expect(newVersions()).toEqual([
      [5, 'transcription', 'starý přepis', 'ai_regenerate', 'claude-starý'],
      [6, 'context', 'starý kontext', 'ai_regenerate', 'claude-starý'],
      [7, 'translation:cs', 'starý překlad', 'ai_regenerate', 'claude-sonnet-starý'],
    ]);
    expect(fake.state.store.document).toEqual(NEW_DOCUMENT);
    expect(translation('cs')).toEqual({
      documentId: 'doc-1',
      language: 'cs',
      text: 'nový překlad',
      model: 'claude-nový',
      inputTokens: null,
      outputTokens: null,
      chargedCredits: null,
      context: null,
      glossaryJson: null,
    });
    // Překlad v jiném jazyce zůstává celý, včetně vlastního kontextu a glosáře
    expect(translation('en')).toEqual(before.translations[1]);
    expect(glossary()).toEqual(NEW_GLOSSARY);
  });

  it('beze změny obsahu: žádná verze, metadata a glosář se přesto přepíšou', async () => {
    await regenerate({
      transcription: 'starý přepis',
      context: 'starý kontext',
      translation: 'starý překlad',
    });

    expect(newVersions()).toEqual([]);
    expect(fake.state.store.versions).toHaveLength(4);
    expect(fake.state.store.document).toEqual({
      ...NEW_DOCUMENT,
      transcription: 'starý přepis',
      context: 'starý kontext',
    });
    expect(translation('cs')).toMatchObject({
      text: 'starý překlad',
      model: 'claude-nový',
      inputTokens: null,
      outputTokens: null,
      chargedCredits: null,
    });
    expect(glossary()).toEqual(NEW_GLOSSARY);
  });

  it('změna jen přepisu: jediná verze', async () => {
    await regenerate({ context: 'starý kontext', translation: 'starý překlad' });

    expect(newVersions()).toEqual([
      [5, 'transcription', 'starý přepis', 'ai_regenerate', 'claude-starý'],
    ]);
  });

  it('změna jen překladu: jediná verze translation:<jazyk>', async () => {
    await regenerate({ transcription: 'starý přepis', context: 'starý kontext' });

    expect(newVersions()).toEqual([
      [5, 'translation:cs', 'starý překlad', 'ai_regenerate', 'claude-sonnet-starý'],
    ]);
    expect(translation('cs')).toMatchObject({ text: 'nový překlad' });
  });

  it('překlad s vlastním kontextem: kontext jde do verze context:<jazyk> i při nezměněném textu a nuluje se', async () => {
    Object.assign(translation('cs')!, {
      context: 'vlastní kontext překladu',
      glossaryJson: '[{"term":"a","definition":"b"}]',
    });

    await regenerate({
      transcription: 'starý přepis',
      context: 'starý kontext',
      translation: 'starý překlad',
    });

    expect(newVersions()).toEqual([
      [5, 'context:cs', 'vlastní kontext překladu', 'ai_regenerate', 'claude-sonnet-starý'],
    ]);
    expect(translation('cs')).toMatchObject({ context: null, glossaryJson: null });
  });

  it('vlastní kontext i změna všeho: čtyři navazující verze v pořadí přepis, kontext, překlad, kontext překladu', async () => {
    Object.assign(translation('cs')!, { context: 'vlastní kontext překladu' });

    await regenerate();

    expect(newVersions().map((v) => [v[0], v[1]])).toEqual([
      [5, 'transcription'],
      [6, 'context'],
      [7, 'translation:cs'],
      [8, 'context:cs'],
    ]);
  });

  it('nový jazyk: překlad se založí s modelem, ostatní překlady a jejich kontexty zůstanou bez verze', async () => {
    const before = initialStore();

    await regenerate({}, 'de');

    expect(newVersions()).toEqual([
      [5, 'transcription', 'starý přepis', 'ai_regenerate', 'claude-starý'],
      [6, 'context', 'starý kontext', 'ai_regenerate', 'claude-starý'],
    ]);
    expect(translation('de')).toEqual({
      documentId: 'doc-1',
      language: 'de',
      text: 'nový překlad',
      model: 'claude-nový',
    });
    expect(translation('cs')).toEqual(before.translations[0]);
    expect(translation('en')).toEqual(before.translations[1]);
  });

  it('jazyk určuje job, ne model: výsledek ohlášený jako en se uloží pod cs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const before = initialStore();

    await regenerate({ translationLanguage: 'en' }, 'cs');
    warn.mockRestore();

    expect(translation('cs')).toMatchObject({ text: 'nový překlad' });
    expect(translation('en')).toEqual(before.translations[1]);
  });

  it('prázdný předchozí kontext dokumentu se jako verze neukládá', async () => {
    fake.state.store.document['context'] = '';

    await regenerate({ transcription: 'starý přepis', translation: 'starý překlad' });

    expect(newVersions()).toEqual([]);
    expect(fake.state.store.document['context']).toBe('nový kontext');
  });

  it('překlad bez modelu: verze překladu nese dosavadní model dokumentu, ne nový', async () => {
    translation('cs')!['model'] = null;

    await regenerate();

    expect(newVersions().map((v) => [v[1], v[4]])).toEqual([
      ['transcription', 'claude-starý'],
      ['context', 'claude-starý'],
      ['translation:cs', 'claude-starý'],
    ]);
    expect(fake.state.store.document['model']).toBe('claude-nový');
  });

  it('neznámý odečet (chargedCredits nezadané) se zapíše jako null', async () => {
    await regenerate({}, 'cs', { chargedCredits: undefined });

    expect(fake.state.store.document['chargedCredits']).toBeNull();
  });

  it('dokument bez verzí: číslování začíná od 1', async () => {
    fake.state.store.versions = [];

    await regenerate();

    expect(fake.state.store.versions.map((v) => v['version'])).toEqual([1, 2, 3]);
  });

  it('prázdný glosář výsledku: starý glosář se odstraní', async () => {
    await regenerate({ glossary: [] });

    expect(glossary()).toEqual([]);
  });

  it('kolize čísla verze: transakce se zopakuje a čísla navážou za souběžnou verzi', async () => {
    fake.state.collisions = 1;

    await regenerate();

    expect(fake.state.transactions).toBe(2);
    expect(newVersions()).toEqual([
      [5, 'translation:en', 'souběžná ruční úprava', 'manual_edit', undefined],
      [6, 'transcription', 'starý přepis', 'ai_regenerate', 'claude-starý'],
      [7, 'context', 'starý kontext', 'ai_regenerate', 'claude-starý'],
      [8, 'translation:cs', 'starý překlad', 'ai_regenerate', 'claude-sonnet-starý'],
    ]);
    expect(fake.state.store.document).toEqual(NEW_DOCUMENT);
  });

  it('opakovaná kolize: po třech pokusech chybu propustí a dokument zůstane beze změny', async () => {
    fake.state.collisions = 99;
    const before = initialStore();

    await expect(regenerate()).rejects.toMatchObject({ code: 'P2002' });

    expect(fake.state.transactions).toBe(3);
    expect(fake.state.store.document).toEqual(before.document);
    expect(fake.state.store.translations).toEqual(before.translations);
    expect(fake.state.store.glossary).toEqual(before.glossary);
  });

  it('jiná chyba než kolize se neopakuje', async () => {
    fake.state.store.translations = null as unknown as Row[];

    await expect(regenerate()).rejects.toThrow();

    expect(fake.state.transactions).toBe(1);
  });
});
