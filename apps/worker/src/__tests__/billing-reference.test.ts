import { describe, it, expect, vi, beforeEach } from 'vitest';

// BIL-3: referenceId odečtů ve workeru musí být deterministický (dřív Date.now()),
// aby opakované zpracování téhož jobu po restartu workeru neúčtovalo dvakrát.

const mocks = vi.hoisted(() => ({
  prisma: {
    processingJob: { update: vi.fn(), updateMany: vi.fn() },
    document: { findUnique: vi.fn(), update: vi.fn() },
    translation: {
      upsert: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    documentVersion: { findFirst: vi.fn(), create: vi.fn() },
    collection: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    collectionVersion: { findFirst: vi.fn(), create: vi.fn() },
    page: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
  createMessage: vi.fn(),
  createVersion: vi.fn(),
}));

vi.mock('@ai-sedlacek/db', () => ({ prisma: mocks.prisma }));
vi.mock('@ai-sedlacek/db/billing', async () => (await import('./billing-mock')).billingModule());
vi.mock('@ai-sedlacek/db/versioning', () => ({ createVersion: mocks.createVersion }));
vi.mock('../lib/llm', () => ({ createMessage: mocks.createMessage, isCliMode: () => false }));

import { handleRetranslate } from '../handlers/retranslate';
import { handleTranslateContext } from '../handlers/translate-context';
import { handleGenerateContext } from '../handlers/generate-context';
import { billing, charges, resetBillingMock } from './billing-mock';
import { COLLECTION_CONTEXT_CHANGED_MESSAGE } from '../lib/collection-context';
import { LLM_MAX_TOKENS } from '@ai-sedlacek/shared';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.processingJob.update.mockResolvedValue({});
  mocks.prisma.translation.upsert.mockResolvedValue({});
  // Retranslace ukládá v transakci – klientem transakce je tady přímo mock prismy
  mocks.prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn(mocks.prisma),
  );
  mocks.prisma.translation.findUnique.mockResolvedValue({ text: 'starý překlad' });
  mocks.prisma.translation.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.translation.create.mockResolvedValue({});
  mocks.prisma.documentVersion.findFirst.mockResolvedValue({ version: 2 });
  mocks.prisma.documentVersion.create.mockResolvedValue({});
  mocks.prisma.document.update.mockResolvedValue({});
  mocks.prisma.collection.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.collectionVersion.findFirst.mockResolvedValue(null);
  mocks.prisma.collectionVersion.create.mockResolvedValue({});
  mocks.prisma.processingJob.updateMany.mockResolvedValue({ count: 1 });
  resetBillingMock();
  mocks.createVersion.mockResolvedValue(undefined);
  mocks.createMessage.mockReset();
  mocks.createMessage.mockResolvedValue({
    text: '{"title": "Kronika"}',
    model: 'claude-sonnet-4-6',
    inputTokens: 100,
    outputTokens: 50,
    stopReason: 'end_turn',
  });
});

/** Spustí handler dvakrát (jako po reclaimu) a vrátí referenceId všech odečtů. */
async function referenceIdsOfTwoRuns(run: () => Promise<void>): Promise<string[][]> {
  const runs: string[][] = [];
  for (let i = 0; i < 2; i++) {
    billing.settleCreditHold.mockClear();
    await run();
    runs.push(charges().map((c) => c.referenceId));
    // Jiný čas mezi běhy – s Date.now() by se klíče lišily
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return runs;
}

describe('deterministické referenceId odečtů (BIL-3)', () => {
  it('retranslate', async () => {
    mocks.prisma.document.findUnique.mockResolvedValue({
      id: 'doc-1',
      transcription: 'text',
      translations: [{ text: 'starý překlad' }],
      page: { userId: 'user-1', collection: null },
    });

    const [first, second] = await referenceIdsOfTwoRuns(() =>
      handleRetranslate('job-r', { documentId: 'doc-1', language: 'cs', userId: 'user-1' }),
    );

    expect(first).toEqual(['retranslate:job-r:doc-1:cs']);
    expect(second).toEqual(first);
    // Změna překladu posune Document.updatedAt (detekce konfliktu v `ais push`).
    expect(mocks.prisma.document.update).toHaveBeenCalledWith({
      where: { id: 'doc-1' },
      data: { updatedAt: expect.any(Date) },
      select: { id: true },
    });
  });

  it('translate-context', async () => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      context: 'kontext',
      contextLanguage: 'cs',
      name: 'Svazek',
      userId: 'user-1',
    });

    const [first, second] = await referenceIdsOfTwoRuns(() =>
      handleTranslateContext('job-t', {
        collectionId: 'col-1',
        targetLanguage: 'en',
        userId: 'user-1',
      }),
    );

    expect(first).toEqual(['translate-context:job-t:col-1:en']);
    expect(second).toEqual(first);
  });

  it('generate-context (kontext i metadata)', async () => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: '',
      title: null,
      author: null,
      yearFrom: null,
      yearTo: null,
      librarySignature: null,
      abstract: null,
    });
    mocks.prisma.page.findMany.mockResolvedValue([
      { displayName: null, filename: 'a.jpg', document: { transcription: 'text' } },
    ]);

    const [first, second] = await referenceIdsOfTwoRuns(() =>
      handleGenerateContext('job-g', { collectionId: 'col-1', pageIds: ['p1'], userId: 'user-1' }),
    );

    // Pořadí odečtů není podstatné (hlavní volání se účtuje hned po něm) – jde
    // o deterministické klíče, shodné mezi běhy.
    expect([...(first ?? [])].sort()).toEqual([
      'generate-context-meta:job-g:col-1',
      'generate-context:job-g:col-1',
    ]);
    expect(second).toEqual(first);
  });
});

// DAT-2 / R-11: useknutý výstup nesmí kontext svazku přepsat (ani vytvořit verzi).
describe('kontext svazku se nepřepíše neúplným výstupem modelu', () => {
  it('translate-context při max_tokens nechá kontext beze změny (ale účtuje)', async () => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      context: 'Původní kontext',
      contextLanguage: 'cs',
      name: 'Svazek',
      userId: 'user-1',
    });
    mocks.createMessage.mockResolvedValue({
      text: 'Truncated transl',
      model: 'claude-sonnet-4-6',
      inputTokens: 100,
      outputTokens: 16000,
      stopReason: 'max_tokens',
    });

    await expect(
      handleTranslateContext('job-t', {
        collectionId: 'col-1',
        targetLanguage: 'en',
        userId: 'user-1',
      }),
    ).rejects.toThrow(/beze změny/);

    expect(mocks.prisma.collection.updateMany).not.toHaveBeenCalled();
    expect(billing.settleCreditHold).toHaveBeenCalledTimes(1);
  });

  it('generate-context při max_tokens nechá kontext beze změny a účtuje', async () => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: '',
      title: null,
      author: null,
      yearFrom: null,
      yearTo: null,
      librarySignature: null,
      abstract: null,
    });
    mocks.prisma.page.findMany.mockResolvedValue([
      { displayName: null, filename: 'a.jpg', document: { transcription: 'text' } },
    ]);
    mocks.createMessage.mockResolvedValue({
      text: '# Kontext (useknutý',
      model: 'claude-sonnet-4-6',
      inputTokens: 100,
      outputTokens: 16000,
      stopReason: 'max_tokens',
    });

    await expect(
      handleGenerateContext('job-g', { collectionId: 'col-1', pageIds: ['p1'], userId: 'user-1' }),
    ).rejects.toThrow(/beze změny/);

    expect(mocks.prisma.collection.updateMany).not.toHaveBeenCalled();
    expect(billing.settleCreditHold).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage.mock.calls[0]![0].maxTokens).toBe(LLM_MAX_TOKENS.generateContext);
  });

  it('generate-context s prázdným výstupem nechá kontext beze změny', async () => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: '',
      title: null,
      author: null,
      yearFrom: null,
      yearTo: null,
      librarySignature: null,
      abstract: null,
    });
    mocks.prisma.page.findMany.mockResolvedValue([
      { displayName: null, filename: 'a.jpg', document: { transcription: 'text' } },
    ]);
    mocks.createMessage.mockResolvedValue({
      text: '',
      model: 'claude-sonnet-4-6',
      inputTokens: 100,
      outputTokens: 0,
      stopReason: 'end_turn',
    });

    await expect(
      handleGenerateContext('job-g', { collectionId: 'col-1', pageIds: ['p1'], userId: 'user-1' }),
    ).rejects.toThrow(/beze změny/);

    expect(mocks.prisma.collection.updateMany).not.toHaveBeenCalled();
  });
});

// R-8: metadata se účtují před parsováním – neplatný JSON nesmí udělat volání zadarmo.
describe('generate-context – metadata z druhého volání (R-8)', () => {
  const CONTEXT = '# Kontext\n\nKronika města.';

  beforeEach(() => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: '',
      title: null,
      author: null,
      yearFrom: null,
      yearTo: null,
      librarySignature: null,
      abstract: null,
    });
    mocks.prisma.page.findMany.mockResolvedValue([
      { displayName: null, filename: 'a.jpg', document: { transcription: 'text' } },
    ]);
  });

  function mockResponses(metadataText: string): void {
    mocks.createMessage
      .mockResolvedValueOnce({
        text: CONTEXT,
        model: 'claude-sonnet-4-6',
        inputTokens: 100,
        outputTokens: 500,
        stopReason: 'end_turn',
      })
      .mockResolvedValueOnce({
        text: metadataText,
        model: 'claude-sonnet-4-6',
        inputTokens: 80,
        outputTokens: 40,
        stopReason: 'end_turn',
      });
  }

  function referenceIds(): string[] {
    return charges().map((c) => c.referenceId);
  }

  it('metadata v ```json bloku naparsuje a uloží', async () => {
    mockResponses('```json\n{"title": "Kronika", "yearFrom": 1450, "author": null}\n```');

    await handleGenerateContext('job-g', {
      collectionId: 'col-1',
      pageIds: ['p1'],
      userId: 'user-1',
    });

    expect(referenceIds()).toEqual([
      'generate-context:job-g:col-1',
      'generate-context-meta:job-g:col-1',
    ]);
    expect(mocks.prisma.collection.updateMany).toHaveBeenCalledWith({
      where: { id: 'col-1', context: '' },
      data: { context: CONTEXT, contextLanguage: 'cs', title: 'Kronika', yearFrom: 1450 },
    });
  });

  it('nevalidní JSON metadat: obě volání se zaúčtují, kontext se uloží bez metadat', async () => {
    mockResponses('Metadata: {title: Kronika');

    await handleGenerateContext('job-g', {
      collectionId: 'col-1',
      pageIds: ['p1'],
      userId: 'user-1',
    });

    // Účtování metadat proběhlo, přestože parsování selhalo.
    expect(referenceIds()).toEqual([
      'generate-context:job-g:col-1',
      'generate-context-meta:job-g:col-1',
    ]);
    const meta = charges()[1]!;
    expect([meta.inputTokens, meta.outputTokens]).toEqual([80, 40]);
    expect(mocks.prisma.collection.updateMany).toHaveBeenCalledWith({
      where: { id: 'col-1', context: '' },
      data: { context: CONTEXT, contextLanguage: 'cs' },
    });
  });
});

describe('generate-context – rezervace kreditu (BIL-1)', () => {
  const CONTEXT = '# Kontext\n\nKronika města.';

  beforeEach(() => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: '',
      title: null,
      author: null,
      yearFrom: null,
      yearTo: null,
      librarySignature: null,
      abstract: null,
    });
    mocks.prisma.page.findMany.mockResolvedValue([
      { displayName: null, filename: 'a.jpg', document: { transcription: 'text' } },
    ]);
  });

  it('bez kreditu na metadata kontext uloží a metadata přeskočí', async () => {
    mocks.createMessage.mockResolvedValueOnce({
      text: CONTEXT,
      model: 'claude-sonnet-4-6',
      inputTokens: 1000,
      outputTokens: 500,
      stopReason: 'end_turn',
    });
    billing.reserveCredits
      .mockImplementationOnce(
        async (p: { userId: string; amount: number; referenceId: string }) => ({
          ok: true,
          hold: { id: 'h1', userId: p.userId, amount: p.amount, referenceId: p.referenceId },
        }),
      )
      .mockResolvedValueOnce({ ok: false, required: 20_000, available: 0 });

    await handleGenerateContext('job-g', {
      collectionId: 'col-1',
      pageIds: ['p1'],
      userId: 'user-1',
    });

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.collection.updateMany).toHaveBeenCalledWith({
      where: { id: 'col-1', context: '' },
      data: { context: CONTEXT, contextLanguage: 'cs' },
    });
  });
});

// Audit 2026-12: job čte kontext svazku na začátku a běží minuty – ruční úprava
// z té doby se nesmí přepsat (kontext svazku nemá historii verzí).
describe('kontext svazku – souběžná ruční úprava během jobu', () => {
  const COLLECTION = {
    id: 'col-1',
    userId: 'user-1',
    name: 'Svazek',
    context: 'Původní kontext',
    contextLanguage: 'cs',
    title: 'Ručně zadaný název',
    author: '',
    yearFrom: 1400,
    yearTo: null,
    librarySignature: null,
    abstract: null,
  };

  beforeEach(() => {
    mocks.prisma.collection.findUnique.mockResolvedValue(COLLECTION);
    mocks.prisma.page.findMany.mockResolvedValue([
      { displayName: null, filename: 'a.jpg', document: { transcription: 'text' } },
    ]);
  });

  function mockGenerate(metadataText: string): void {
    mocks.createMessage
      .mockResolvedValueOnce({
        text: '# Nový kontext',
        model: 'claude-sonnet-4-6',
        inputTokens: 100,
        outputTokens: 500,
        stopReason: 'end_turn',
      })
      .mockResolvedValueOnce({
        text: metadataText,
        model: 'claude-sonnet-4-6',
        inputTokens: 80,
        outputTokens: 40,
        stopReason: 'end_turn',
      });
  }

  it('generate-context zapisuje podmíněně a metadata doplní jen do prázdných polí', async () => {
    mockGenerate(
      '{"title": "Název od modelu", "author": "Autor", "yearFrom": 1450, "yearTo": 1460, "librarySignature": null, "abstract": "Popis"}',
    );

    await handleGenerateContext('job-g', {
      collectionId: 'col-1',
      pageIds: ['p1'],
      userId: 'user-1',
    });

    expect(mocks.prisma.collection.updateMany).toHaveBeenCalledWith({
      // Jen pokud kontext pořád odpovídá stavu ze začátku jobu
      where: { id: 'col-1', context: 'Původní kontext' },
      // title a yearFrom vyplnil uživatel – nepřepisují se
      data: {
        context: '# Nový kontext',
        contextLanguage: 'cs',
        author: 'Autor',
        yearTo: 1460,
        abstract: 'Popis',
      },
    });
    // Předchozí kontext jde do historie verzí – se zdrojem a modelem změny
    expect(mocks.prisma.collectionVersion.create).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.collectionVersion.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        collectionId: 'col-1',
        version: 1,
        content: 'Původní kontext',
        source: 'ai_generate',
        model: 'claude-sonnet-4-6',
      }),
    });
    expect(mocks.prisma.processingJob.updateMany).toHaveBeenCalledWith({
      where: { id: 'job-g', status: 'running' },
      data: { status: 'completed', currentStep: 'Hotovo', completedPages: 2 },
    });
  });

  it('generate-context: kontext mezitím upraven → nic nepřepíše, skončí chybou, obsah neloguje', async () => {
    mockGenerate('{"title": "Název"}');
    mocks.prisma.collection.updateMany.mockResolvedValue({ count: 0 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      handleGenerateContext('job-g', { collectionId: 'col-1', pageIds: ['p1'], userId: 'user-1' }),
    ).rejects.toThrow(COLLECTION_CONTEXT_CHANGED_MESSAGE);

    // Zaplacený výstup je v logu, job se neoznačí jako dokončený
    // Do logu jde jen rozsah zahozeného výstupu, ne obsah dokumentu.
    expect(warn.mock.calls.some((c) => String(c[1]).includes('contextLength'))).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[1]).includes('# Nový kontext'))).toBe(false);
    warn.mockRestore();
    expect(mocks.prisma.processingJob.updateMany).not.toHaveBeenCalled();
    // Zápis neproběhl → žádná verze
    expect(mocks.prisma.collectionVersion.create).not.toHaveBeenCalled();
    // Spotřeba obou volání se účtuje
    expect(charges()).toHaveLength(2);
  });

  it('generate-context: selhaný odečet za kontext → metadata se už nevolají, kontext se uloží', async () => {
    mockGenerate('{"title": "Název"}');
    billing.settleCreditHold.mockRejectedValueOnce(new Error('db down'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handleGenerateContext('job-g', {
      collectionId: 'col-1',
      pageIds: ['p1'],
      userId: 'user-1',
    });

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls.some((c) => c[0] === '[Billing] UNBILLED_LLM_CALL')).toBe(true);
    errorLog.mockRestore();
    expect(mocks.prisma.collection.updateMany).toHaveBeenCalledWith({
      where: { id: 'col-1', context: 'Původní kontext' },
      data: { context: '# Nový kontext', contextLanguage: 'cs' },
    });
  });

  it('translate-context zapisuje podmíněně; při změně kontextu nic nepřepíše', async () => {
    mocks.createMessage.mockResolvedValue({
      text: 'Translated context',
      model: 'claude-sonnet-4-6',
      inputTokens: 100,
      outputTokens: 50,
      stopReason: 'end_turn',
    });
    const job = { collectionId: 'col-1', targetLanguage: 'en', userId: 'user-1' };

    await handleTranslateContext('job-t', job);
    expect(mocks.prisma.collection.updateMany).toHaveBeenCalledWith({
      where: { id: 'col-1', context: 'Původní kontext' },
      data: { context: 'Translated context', contextLanguage: 'en' },
    });
    // Originál (s původním jazykem) zůstává v historii verzí
    expect(mocks.prisma.collectionVersion.create).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.collectionVersion.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        collectionId: 'col-1',
        content: 'Původní kontext',
        contextLanguage: 'cs',
        source: 'ai_translate',
        model: 'claude-sonnet-4-6',
      }),
    });

    mocks.prisma.collectionVersion.create.mockClear();
    mocks.prisma.processingJob.updateMany.mockClear();
    mocks.prisma.collection.updateMany.mockResolvedValue({ count: 0 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(handleTranslateContext('job-t', job)).rejects.toThrow(
      COLLECTION_CONTEXT_CHANGED_MESSAGE,
    );
    warn.mockRestore();
    expect(mocks.prisma.processingJob.updateMany).not.toHaveBeenCalled();
    expect(mocks.prisma.collectionVersion.create).not.toHaveBeenCalled();
  });

  it('translate-context odmítne svazek jiného uživatele', async () => {
    await expect(
      handleTranslateContext('job-t', {
        collectionId: 'col-1',
        targetLanguage: 'en',
        userId: 'someone-else',
      }),
    ).rejects.toThrow();
    expect(mocks.createMessage).not.toHaveBeenCalled();
  });
});

// Audit 2026-12: zrušený job nesmí textový handler na konci přepsat na completed
describe('zrušený job – závěrečný zápis stavu', () => {
  it('retranslate zapisuje completed jen přes podmínku status = running', async () => {
    mocks.prisma.document.findUnique.mockResolvedValue({
      id: 'doc-1',
      transcription: 'text',
      translations: [{ text: 'starý překlad' }],
      page: { userId: 'user-1', collection: null },
    });
    // Job byl během volání modelu zrušen → podmíněný zápis nic nenajde
    mocks.prisma.processingJob.updateMany.mockResolvedValue({ count: 0 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handleRetranslate('job-r', { documentId: 'doc-1', language: 'cs', userId: 'user-1' });

    warn.mockRestore();
    expect(mocks.prisma.processingJob.updateMany).toHaveBeenCalledWith({
      where: { id: 'job-r', status: 'running' },
      data: { status: 'completed', currentStep: 'Hotovo', completedPages: 1 },
    });
    // Žádný nepodmíněný zápis stavu
    expect(mocks.prisma.processingJob.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: expect.anything() }) }),
    );
  });
});
