import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { applyOcrResultToDocument } from '../ocr-result';
import type { ApplyOcrResultParams } from '../ocr-result';

// Klient uvnitř transakce – zaznamenává pořadí a argumenty zápisů.
const ops: { op: string; args: unknown }[] = [];
const findDocument = vi.fn();
const findLastVersion = vi.fn();
const createVersions = vi.fn();
function record(op: string) {
  return async (args: unknown): Promise<unknown> => {
    ops.push({ op, args });
    return {};
  };
}
const tx = {
  document: { findUniqueOrThrow: findDocument, update: record('document.update') },
  documentVersion: {
    findFirst: findLastVersion,
    createMany: (args: unknown) => {
      ops.push({ op: 'documentVersion.createMany', args });
      return createVersions(args);
    },
  },
  translation: { upsert: record('translation.upsert') },
  glossaryEntry: {
    deleteMany: record('glossaryEntry.deleteMany'),
    createMany: record('glossaryEntry.createMany'),
  },
};
const transaction = vi.fn();
const db = { $transaction: transaction } as unknown as Pick<PrismaClient, '$transaction'>;

const result = {
  transcription: 'nový přepis',
  detectedLanguage: 'la',
  translation: 'nový překlad',
  // Záměrně jiný než `language` – funkce ho nesmí číst
  translationLanguage: 'en',
  context: 'nový kontext',
  glossary: [{ term: 'purkmistr', definition: 'starosta' }],
};

/** Parametry reparse: bez nového zpracování. */
const reparse: ApplyOcrResultParams = {
  documentId: 'doc-1',
  result,
  language: 'cs',
};

/** Parametry regenerace: s metadaty nového zpracování. */
const regenerate: ApplyOcrResultParams = {
  ...reparse,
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

function opArgs(op: string): Record<string, unknown> {
  return ops.find((o) => o.op === op)!.args as Record<string, unknown>;
}

const p2002 = (): Error => Object.assign(new Error('Unique constraint'), { code: 'P2002' });

beforeEach(() => {
  vi.clearAllMocks();
  ops.length = 0;
  findDocument.mockResolvedValue({
    transcription: 'starý přepis',
    context: 'starý kontext',
    model: 'model-dokumentu',
    translations: [{ text: 'starý překlad', context: 'vlastní kontext', model: 'model-překladu' }],
  });
  findLastVersion.mockResolvedValue({ version: 4 });
  createVersions.mockResolvedValue({ count: 0 });
  transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
});

describe('applyOcrResultToDocument', () => {
  it('čte jen přepis, kontext, model a překlad v zapisovaném jazyce (ne rawResponse)', async () => {
    await applyOcrResultToDocument(db, reparse);

    expect(findDocument).toHaveBeenCalledWith({
      where: { id: 'doc-1' },
      select: {
        transcription: true,
        context: true,
        model: true,
        translations: {
          where: { language: 'cs' },
          select: { text: true, context: true, model: true },
        },
      },
    });
  });

  it('verze předchozího obsahu zapisuje před přepisem, ve stejné transakci', async () => {
    expect(await applyOcrResultToDocument(db, reparse)).toEqual({ id: 'doc-1' });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(ops.map((o) => o.op)).toEqual([
      'documentVersion.createMany',
      'document.update',
      'translation.upsert',
      'glossaryEntry.deleteMany',
      'glossaryEntry.createMany',
    ]);
    expect(opArgs('documentVersion.createMany')).toEqual({
      data: [
        { version: 5, field: 'transcription', content: 'starý přepis', model: 'model-dokumentu' },
        { version: 6, field: 'context', content: 'starý kontext', model: 'model-dokumentu' },
        { version: 7, field: 'translation:cs', content: 'starý překlad', model: 'model-překladu' },
        { version: 8, field: 'context:cs', content: 'vlastní kontext', model: 'model-překladu' },
      ].map((v) => ({ documentId: 'doc-1', source: 'ai_regenerate', ...v })),
    });
    expect(opArgs('glossaryEntry.deleteMany')).toEqual({ where: { documentId: 'doc-1' } });
    expect(opArgs('glossaryEntry.createMany')).toEqual({
      data: [{ documentId: 'doc-1', term: 'purkmistr', definition: 'starosta' }],
    });
  });

  it('verze nesou model předchozího obsahu, ne model nového zpracování', async () => {
    await applyOcrResultToDocument(db, regenerate);

    const { data } = opArgs('documentVersion.createMany') as {
      data: { field: string; model: string | undefined }[];
    };
    expect(data.map((v) => [v.field, v.model])).toEqual([
      ['transcription', 'model-dokumentu'],
      ['context', 'model-dokumentu'],
      ['translation:cs', 'model-překladu'],
      ['context:cs', 'model-překladu'],
    ]);
  });

  it.each([
    ['model-dokumentu', 'model-dokumentu'],
    [null, undefined],
  ])(
    'překlad bez modelu: verze překladu nese model dokumentu (%s)',
    async (documentModel, expected) => {
      findDocument.mockResolvedValue({
        transcription: 'starý přepis',
        context: 'starý kontext',
        model: documentModel,
        translations: [{ text: 'starý překlad', context: 'vlastní kontext', model: null }],
      });

      await applyOcrResultToDocument(db, regenerate);

      const { data } = opArgs('documentVersion.createMany') as {
        data: { model: string | undefined }[];
      };
      expect(data.map((v) => v.model)).toEqual([expected, expected, expected, expected]);
    },
  );

  it('bez `processing` (reparse), text překladu se mění: metadata dokumentu nezapisuje, překlad dostane model dokumentu a spotřeba retranslace se vynuluje', async () => {
    await applyOcrResultToDocument(db, reparse);

    expect(opArgs('document.update')).toEqual({
      where: { id: 'doc-1' },
      data: { transcription: 'nový přepis', detectedLanguage: 'la', context: 'nový kontext' },
    });
    expect(opArgs('translation.upsert')).toEqual({
      where: { documentId_language: { documentId: 'doc-1', language: 'cs' } },
      update: {
        text: 'nový překlad',
        model: 'model-dokumentu',
        inputTokens: null,
        outputTokens: null,
        chargedCredits: null,
        context: null,
        glossaryJson: null,
      },
      create: {
        documentId: 'doc-1',
        language: 'cs',
        text: 'nový překlad',
        model: 'model-dokumentu',
      },
    });
  });

  it('bez `processing` (reparse), text překladu se nemění: metadata překladu nechává', async () => {
    findDocument.mockResolvedValue({
      transcription: 'starý přepis',
      context: 'starý kontext',
      model: 'model-dokumentu',
      translations: [{ text: 'nový překlad', context: null, model: 'model-překladu' }],
    });

    await applyOcrResultToDocument(db, reparse);

    expect(opArgs('translation.upsert')).toMatchObject({
      update: { text: 'nový překlad', context: null, glossaryJson: null },
    });
    expect(Object.keys(opArgs('translation.upsert')['update'] as object).sort()).toEqual([
      'context',
      'glossaryJson',
      'text',
    ]);
  });

  it('s `processing` se metadata překladu přepíšou i při nezměněném textu', async () => {
    findDocument.mockResolvedValue({
      transcription: 'starý přepis',
      context: 'starý kontext',
      model: 'model-dokumentu',
      translations: [{ text: 'nový překlad', context: null, model: 'model-překladu' }],
    });

    await applyOcrResultToDocument(db, regenerate);

    expect(opArgs('translation.upsert')).toMatchObject({
      update: { model: 'nový-model', inputTokens: null, outputTokens: null, chargedCredits: null },
    });
  });

  it('bez `processing`, dokument bez modelu: překlad se zakládá bez modelu', async () => {
    findDocument.mockResolvedValue({
      transcription: 'starý přepis',
      context: 'starý kontext',
      model: null,
      translations: [],
    });

    await applyOcrResultToDocument(db, reparse);

    expect(opArgs('translation.upsert')).toMatchObject({
      update: { model: null, chargedCredits: null },
      create: { documentId: 'doc-1', language: 'cs', text: 'nový překlad' },
    });
    expect(opArgs('translation.upsert')['create']).not.toHaveProperty('model');
  });

  it('s `processing` (regenerace): přepíše metadata dokumentu a vynuluje spotřebu překladu', async () => {
    await applyOcrResultToDocument(db, regenerate);

    expect(opArgs('document.update')).toEqual({
      where: { id: 'doc-1' },
      data: {
        transcription: 'nový přepis',
        detectedLanguage: 'la',
        context: 'nový kontext',
        rawResponse: 'nová odpověď',
        model: 'nový-model',
        inputTokens: 1000,
        outputTokens: 500,
        processingTimeMs: 1234,
        chargedCredits: 16_100,
        batchId: 'job-1',
      },
    });
    expect(opArgs('translation.upsert')).toEqual({
      where: { documentId_language: { documentId: 'doc-1', language: 'cs' } },
      update: {
        text: 'nový překlad',
        model: 'nový-model',
        inputTokens: null,
        outputTokens: null,
        chargedCredits: null,
        context: null,
        glossaryJson: null,
      },
      create: { documentId: 'doc-1', language: 'cs', text: 'nový překlad', model: 'nový-model' },
    });
  });

  it('nezměněný obsah bez vlastního kontextu překladu: žádná verze ani dotaz na poslední verzi', async () => {
    findDocument.mockResolvedValue({
      transcription: 'nový přepis',
      context: 'nový kontext',
      translations: [{ text: 'nový překlad', context: null }],
    });

    await applyOcrResultToDocument(db, regenerate);

    expect(findLastVersion).not.toHaveBeenCalled();
    expect(createVersions).not.toHaveBeenCalled();
    expect(ops.map((o) => o.op)).toEqual([
      'document.update',
      'translation.upsert',
      'glossaryEntry.deleteMany',
      'glossaryEntry.createMany',
    ]);
  });

  it.each([
    ['reparse', reparse],
    ['regenerace', regenerate],
  ])('prázdný předchozí kontext se jako verze neukládá (%s)', async (_name, params) => {
    findDocument.mockResolvedValue({
      transcription: 'nový přepis',
      context: '',
      model: 'model-dokumentu',
      translations: [],
    });

    await applyOcrResultToDocument(db, params);

    expect(createVersions).not.toHaveBeenCalled();
    expect(opArgs('document.update')).toMatchObject({ data: { context: 'nový kontext' } });
  });

  it('překlad v daném jazyce neexistuje: žádná verze překladu, čísla od 1 u dokumentu bez verzí', async () => {
    findDocument.mockResolvedValue({
      transcription: 'starý přepis',
      context: 'starý kontext',
      translations: [],
    });
    findLastVersion.mockResolvedValue(null);

    await applyOcrResultToDocument(db, reparse);

    const { data } = opArgs('documentVersion.createMany') as {
      data: { version: number; field: string }[];
    };
    expect(data.map((v) => [v.version, v.field])).toEqual([
      [1, 'transcription'],
      [2, 'context'],
    ]);
  });

  it.each([
    ['reparse', reparse],
    ['regenerace', regenerate],
  ])('kolize čísla verze: opakuje celou transakci nejvýš pětkrát (%s)', async (_name, params) => {
    createVersions.mockRejectedValue(p2002());

    await expect(applyOcrResultToDocument(db, params)).rejects.toMatchObject({ code: 'P2002' });
    expect(transaction).toHaveBeenCalledTimes(5);
  });

  it('kolize čtyřikrát po sobě: pátý pokus uspěje', async () => {
    createVersions.mockRejectedValue(p2002());
    transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => {
      if (transaction.mock.calls.length === 5) createVersions.mockResolvedValue({ count: 4 });
      return fn(tx);
    });

    await expect(applyOcrResultToDocument(db, regenerate)).resolves.toEqual({ id: 'doc-1' });
    expect(transaction).toHaveBeenCalledTimes(5);
  });

  it('po kolizi druhý pokus uspěje', async () => {
    createVersions.mockRejectedValueOnce(p2002()).mockResolvedValueOnce({ count: 4 });

    await expect(applyOcrResultToDocument(db, regenerate)).resolves.toEqual({ id: 'doc-1' });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('jiná chyba se neopakuje', async () => {
    createVersions.mockRejectedValue(new Error('spojení spadlo'));

    await expect(applyOcrResultToDocument(db, regenerate)).rejects.toThrow('spojení spadlo');
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
