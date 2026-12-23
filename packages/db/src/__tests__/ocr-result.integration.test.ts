/**
 * Integrační test zápisu výsledku OCR do existujícího dokumentu proti skutečné
 * PostgreSQL (transakce, rollback, unikátní klíč čísla verze).
 *
 * Spouští se jen s proměnnou `BILLING_IT_DATABASE_URL` (prázdná databáze
 * s aplikovanými migracemi – stejná jako u integračního testu billingu), jinak
 * se přeskočí:
 *
 *   BILLING_IT_DATABASE_URL=postgresql://…/aisedlacek_test npx vitest run ocr-result.integration
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { ApplyOcrResultParams } from '../ocr-result';

const url = process.env.BILLING_IT_DATABASE_URL;

describe.skipIf(!url)('applyOcrResultToDocument proti PostgreSQL', () => {
  let prisma: PrismaClient;
  let apply: typeof import('../ocr-result').applyOcrResultToDocument;
  let createVersion: typeof import('../versioning').createVersion;
  const userIds: string[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    ({ prisma } = await import('../client'));
    ({ applyOcrResultToDocument: apply } = await import('../ocr-result'));
    ({ createVersion } = await import('../versioning'));
  });

  afterAll(async () => {
    if (!prisma) return;
    // Stránky, dokumenty, překlady, glosář i verze se smažou kaskádou
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  /** Dokument se dvěma překlady (anglický s vlastním kontextem), glosářem a 2 verzemi. */
  async function seedDocument(): Promise<string> {
    const user = await prisma.user.create({
      data: { email: `ocr-result-it-${Date.now()}-${Math.random()}@example.test` },
    });
    userIds.push(user.id);
    const page = await prisma.page.create({
      data: {
        userId: user.id,
        filename: 'strana.jpg',
        hash: 'hash-1',
        imageUrl: '/uploads/strana.jpg',
        status: 'done',
      },
    });
    const doc = await prisma.document.create({
      data: {
        pageId: page.id,
        hash: 'hash-1',
        rawResponse: 'stará odpověď',
        transcription: 'starý přepis',
        detectedLanguage: 'la',
        context: 'starý kontext',
        model: 'starý-model',
        inputTokens: 11,
        outputTokens: 22,
        processingTimeMs: 33,
        batchId: 'starý-job',
        chargedCredits: 444,
        glossary: { create: [{ term: 'starý', definition: 'termín' }] },
        translations: {
          create: [
            {
              language: 'cs',
              text: 'starý překlad',
              model: 'model-retranslace',
              inputTokens: 5,
              outputTokens: 6,
              chargedCredits: 77,
              context: 'vlastní kontext českého překladu',
              glossaryJson: '[{"term":"a","definition":"b"}]',
            },
            {
              language: 'en',
              text: 'old translation',
              model: 'model-retranslace',
              chargedCredits: 88,
              context: 'English context',
              glossaryJson: '[{"term":"old","definition":"term"}]',
            },
          ],
        },
      },
    });
    await prisma.documentVersion.createMany({
      data: [1, 2].map((version) => ({
        documentId: doc.id,
        version,
        field: 'transcription',
        content: `verze ${version}`,
        source: 'ai_initial',
      })),
    });
    return doc.id;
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

  function regenerateParams(documentId: string): ApplyOcrResultParams {
    return {
      documentId,
      result,
      language: 'cs',
      processing: {
        rawResponse: 'nová odpověď',
        model: 'nový-model',
        inputTokens: 1000,
        outputTokens: 500,
        processingTimeMs: 1234,
        chargedCredits: 16_100,
        batchId: 'job-1',
      },
    };
  }

  function reparseParams(documentId: string): ApplyOcrResultParams {
    return {
      documentId,
      result,
      language: 'cs',
    };
  }

  async function load(documentId: string) {
    const doc = await prisma.document.findUniqueOrThrow({
      where: { id: documentId },
      include: {
        translations: { orderBy: { language: 'asc' } },
        glossary: { orderBy: { term: 'asc' } },
        versions: { orderBy: { version: 'asc' } },
      },
    });
    return {
      doc,
      cs: doc.translations.find((t) => t.language === 'cs'),
      en: doc.translations.find((t) => t.language === 'en'),
      glossary: doc.glossary.map((g) => [g.term, g.definition]),
      versions: doc.versions.map((v) => [v.version, v.field, v.content, v.source, v.model]),
    };
  }

  /**
   * Klient, jehož transakce v zadaném kroku udělá něco navíc – tím se vyvolá
   * skutečná kolize unikátního klíče nebo selhání uprostřed transakce.
   */
  function withHook(hook: (model: string, method: string, value: unknown) => Promise<void>): {
    db: Pick<PrismaClient, '$transaction'>;
    transactions: () => number;
  } {
    let transactions = 0;
    const db = {
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => {
        transactions++;
        return prisma.$transaction((tx) =>
          fn(
            new Proxy(tx, {
              get(target, model: string) {
                const delegate = Reflect.get(target, model) as object;
                return new Proxy(delegate, {
                  get(d, method: string) {
                    const original = Reflect.get(d, method) as (a: unknown) => Promise<unknown>;
                    return async (args: unknown) => {
                      const value = await original.call(d, args);
                      await hook(model, method, value);
                      return value;
                    };
                  },
                });
              },
            }),
          ),
        );
      },
    } as unknown as Pick<PrismaClient, '$transaction'>;
    return { db, transactions: () => transactions };
  }

  it('regenerace: předchozí obsah do verzí, dokument, překlad a glosář přepsané, jiný jazyk beze změny', async () => {
    const id = await seedDocument();
    const before = await load(id);

    expect(await apply(prisma, regenerateParams(id))).toEqual({ id });

    const after = await load(id);
    expect(after.versions).toEqual([
      ...before.versions,
      // Model, který přepisovaný obsah vytvořil – ne model nového zpracování
      [3, 'transcription', 'starý přepis', 'ai_regenerate', 'starý-model'],
      [4, 'context', 'starý kontext', 'ai_regenerate', 'starý-model'],
      [5, 'translation:cs', 'starý překlad', 'ai_regenerate', 'model-retranslace'],
      [6, 'context:cs', 'vlastní kontext českého překladu', 'ai_regenerate', 'model-retranslace'],
    ]);
    expect(after.doc).toMatchObject({
      id,
      pageId: before.doc.pageId,
      createdAt: before.doc.createdAt,
      transcription: 'nový přepis',
      detectedLanguage: 'cs-old',
      context: 'nový kontext',
      rawResponse: 'nová odpověď',
      model: 'nový-model',
      inputTokens: 1000,
      outputTokens: 500,
      processingTimeMs: 1234,
      batchId: 'job-1',
      chargedCredits: 16_100,
    });
    expect(after.cs).toEqual({
      ...before.cs,
      text: 'nový překlad',
      model: 'nový-model',
      inputTokens: null,
      outputTokens: null,
      chargedCredits: null,
      context: null,
      glossaryJson: null,
    });
    expect(after.en).toEqual(before.en);
    expect(after.glossary).toEqual([
      ['purkmistr', 'starosta'],
      ['rychtář', 'soudce'],
    ]);
  });

  it('reparse: metadata zpracování dokumentu zůstávají, přepsaný překlad ztrácí spotřebu retranslace', async () => {
    const id = await seedDocument();
    const before = await load(id);

    await apply(prisma, reparseParams(id));

    const after = await load(id);
    expect(after.versions.slice(2)).toEqual([
      [3, 'transcription', 'starý přepis', 'ai_regenerate', 'starý-model'],
      [4, 'context', 'starý kontext', 'ai_regenerate', 'starý-model'],
      [5, 'translation:cs', 'starý překlad', 'ai_regenerate', 'model-retranslace'],
      [6, 'context:cs', 'vlastní kontext českého překladu', 'ai_regenerate', 'model-retranslace'],
    ]);
    expect(after.doc).toMatchObject({
      transcription: 'nový přepis',
      detectedLanguage: 'cs-old',
      context: 'nový kontext',
      rawResponse: 'stará odpověď',
      model: 'starý-model',
      inputTokens: 11,
      outputTokens: 22,
      processingTimeMs: 33,
      batchId: 'starý-job',
      chargedCredits: 444,
    });
    // Text teď pochází z OCR odpovědi dokumentu – model dokumentu, žádná cena retranslace
    expect(after.cs).toEqual({
      ...before.cs,
      text: 'nový překlad',
      model: 'starý-model',
      inputTokens: null,
      outputTokens: null,
      chargedCredits: null,
      context: null,
      glossaryJson: null,
    });
    expect(after.en).toEqual(before.en);
  });

  it('reparse beze změny textu překladu: model, tokeny i odečet retranslace zůstávají', async () => {
    const id = await seedDocument();
    const before = await load(id);

    await apply(prisma, {
      ...reparseParams(id),
      result: { ...result, translation: 'starý překlad' },
    });

    const after = await load(id);
    expect(after.cs).toEqual({ ...before.cs, context: null, glossaryJson: null });
    expect(after.doc.transcription).toBe('nový přepis');
  });

  it('reparse do nového jazyka: překlad se založí s modelem dokumentu a bez ceny', async () => {
    const id = await seedDocument();

    await apply(prisma, { ...reparseParams(id), language: 'de' });

    const after = await load(id);
    expect(after.doc.translations.find((t) => t.language === 'de')).toMatchObject({
      text: 'nový překlad',
      model: 'starý-model',
      inputTokens: null,
      outputTokens: null,
      chargedCredits: null,
    });
  });

  it('prázdný předchozí kontext dokumentu: žádná prázdná verze, kontext se přepíše', async () => {
    const id = await seedDocument();
    await prisma.document.update({ where: { id }, data: { context: '' } });

    await apply(prisma, regenerateParams(id));

    const after = await load(id);
    expect(after.versions.slice(2).map((v) => v[1])).toEqual([
      'transcription',
      'translation:cs',
      'context:cs',
    ]);
    expect(after.doc.context).toBe('nový kontext');
  });

  it('opakované použití téhož výsledku: žádná další verze, glosář se nezdvojí', async () => {
    const id = await seedDocument();
    await apply(prisma, regenerateParams(id));
    const first = await load(id);

    await apply(prisma, regenerateParams(id));

    const second = await load(id);
    expect(second.versions).toEqual(first.versions);
    expect(second.glossary).toEqual(first.glossary);
  });

  it('nový jazyk: překlad se založí, existující překlady i jejich kontexty zůstanou bez verze', async () => {
    const id = await seedDocument();
    const before = await load(id);

    await apply(prisma, { ...regenerateParams(id), language: 'de' });

    const after = await load(id);
    expect(after.versions.slice(2).map((v) => v[1])).toEqual(['transcription', 'context']);
    expect(after.doc.translations.find((t) => t.language === 'de')).toMatchObject({
      text: 'nový překlad',
      model: 'nový-model',
      context: null,
      chargedCredits: null,
    });
    expect(after.cs).toEqual(before.cs);
    expect(after.en).toEqual(before.en);
  });

  it('skutečná kolize čísla verze: transakce se vrátí celá, opakuje se a čísla navážou', async () => {
    const id = await seedDocument();
    let raced = false;
    // Jiný zápis (mimo naši transakci) obsadí číslo verze hned poté, co si ho
    // naše transakce přečetla – createMany pak narazí na unikátní klíč.
    const { db, transactions } = withHook(async (model, method, value) => {
      if (model !== 'documentVersion' || method !== 'findFirst' || raced) return;
      raced = true;
      await prisma.documentVersion.create({
        data: {
          documentId: id,
          version: ((value as { version: number } | null)?.version ?? 0) + 1,
          field: 'translation:en',
          content: 'souběžná ruční úprava',
          source: 'manual_edit',
        },
      });
    });

    await apply(db, regenerateParams(id));

    expect(transactions()).toBe(2);
    const after = await load(id);
    expect(after.versions.slice(2).map((v) => [v[0], v[1], v[3]])).toEqual([
      [3, 'translation:en', 'manual_edit'],
      [4, 'transcription', 'ai_regenerate'],
      [5, 'context', 'ai_regenerate'],
      [6, 'translation:cs', 'ai_regenerate'],
      [7, 'context:cs', 'ai_regenerate'],
    ]);
    expect(after.doc.transcription).toBe('nový přepis');
    expect(after.glossary).toHaveLength(2);
  });

  it('selhání uprostřed transakce: nezůstane verze bez změny ani změna bez verze', async () => {
    const id = await seedDocument();
    const before = await load(id);
    const { db, transactions } = withHook(async (model, method) => {
      if (model === 'translation' && method === 'upsert') throw new Error('spojení spadlo');
    });

    await expect(apply(db, regenerateParams(id))).rejects.toThrow('spojení spadlo');

    expect(transactions()).toBe(1);
    expect(await load(id)).toEqual(before);
  });

  it('souběh s ručními zápisy verzí: žádná verze se neztratí a čísla jsou souvislá', async () => {
    const id = await seedDocument();

    await Promise.all([
      // Každý neúspěch znamená cizí potvrzený zápis – ty jsou dva, pět pokusů stačí
      apply(prisma, regenerateParams(id)),
      createVersion(id, 'transcription', 'ruční úprava A', 'manual_edit'),
      createVersion(id, 'translation:en', 'ruční úprava B', 'manual_edit'),
    ]);

    const after = await load(id);
    expect(after.versions.map((v) => v[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(after.versions.map((v) => v[2])).toEqual(
      expect.arrayContaining([
        'ruční úprava A',
        'ruční úprava B',
        'starý přepis',
        'starý kontext',
        'starý překlad',
        'vlastní kontext českého překladu',
      ]),
    );
  });

  it('neexistující dokument: chyba a nic se nezaloží', async () => {
    await expect(apply(prisma, regenerateParams('neexistuje'))).rejects.toThrow();
    expect(await prisma.translation.count({ where: { documentId: 'neexistuje' } })).toBe(0);
  });
});
