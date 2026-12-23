import { describe, it, expect, vi, beforeEach } from 'vitest';

// Review 2026-10: useknutý nebo odmítnutý výstup nesmí přepsat kontext dokumentu
// (nález 3) a závěrečný zápis errors zachová značky reclaimu (nález 6).

const mocks = vi.hoisted(() => ({
  prisma: {
    processingJob: { update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
    collection: { findUnique: vi.fn() },
    document: { updateMany: vi.fn() },
    translation: { updateMany: vi.fn() },
    documentVersion: { findFirst: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(),
  },
  createMessage: vi.fn(),
}));

vi.mock('@ai-sedlacek/db', () => ({ prisma: mocks.prisma }));
vi.mock('@ai-sedlacek/db/billing', async () => (await import('./billing-mock')).billingModule());
vi.mock('../lib/llm', () => ({ createMessage: mocks.createMessage, isCliMode: () => false }));

import {
  FIX_CONTEXT_CHANGED_NOTE,
  FIX_CONTEXT_SKIPPED_NOTE,
  documentContextLanguage,
  fixTargets,
  handleFixContexts,
} from '../handlers/fix-contexts';
import { BILLING_FAILED_MESSAGE } from '../lib/billed-message';
import { requestShutdown, resetShutdownForTests, SHUTDOWN_REQUEUED_STEP } from '../lib/shutdown';
import {
  billing,
  blockReservationsByOtherHolds,
  charges,
  refuseReservations,
  resetBillingMock,
} from './billing-mock';
import { RECLAIM_MARKER } from '../lib/reclaim';
import { countFixContextSkipped } from '@ai-sedlacek/shared';

function response(text: string, stopReason: string): Record<string, unknown> {
  return { text, model: 'claude-sonnet-4-6', inputTokens: 300, outputTokens: 2048, stopReason };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.processingJob.update.mockResolvedValue({});
  mocks.prisma.processingJob.findUnique.mockResolvedValue({ status: 'running', errors: [] });
  mocks.prisma.processingJob.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.document.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.translation.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.documentVersion.findFirst.mockResolvedValue({ version: 3 });
  mocks.prisma.documentVersion.create.mockResolvedValue({});
  // Klientem transakce je přímo mock prismy
  mocks.prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn(mocks.prisma),
  );
  resetShutdownForTests();
  mocks.prisma.collection.findUnique.mockResolvedValue({
    id: 'col-1',
    userId: 'user-1',
    name: 'Svazek',
    context: 'Kontext svazku',
    pages: [
      { document: { id: 'doc-1', context: 'starý kontext 1', transcription: 't1' } },
      { document: { id: 'doc-2', context: 'starý kontext 2', transcription: 't2' } },
    ],
  });
  resetBillingMock();
});

describe('fix-contexts – neúplný výstup modelu', () => {
  it('useknutý kontext neuloží (ale naúčtuje), ostatní dokumenty opraví', async () => {
    mocks.createMessage
      .mockResolvedValueOnce(response('Useknutý kont', 'max_tokens'))
      .mockResolvedValueOnce(response('Nový kontext 2', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    // doc-1 beze změny, doc-2 opraven
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledTimes(1);
    // Podmíněný zápis: jen pokud kontext pořád odpovídá stavu ze začátku jobu
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledWith({
      where: { id: 'doc-2', context: 'starý kontext 2' },
      data: { context: 'Nový kontext 2' },
    });
    expect(mocks.prisma.documentVersion.create).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.documentVersion.create).toHaveBeenCalledWith({
      data: {
        documentId: 'doc-2',
        version: 4,
        field: 'context',
        content: 'starý kontext 2',
        source: 'ai_regenerate',
        model: 'claude-sonnet-4-6',
      },
    });
    // Obě volání se naúčtují
    expect(charges().map((c) => c.referenceId)).toEqual([
      'fix-context:job-f:doc-1',
      'fix-context:job-f:doc-2',
    ]);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      errors: [expect.stringMatching(/^Dokument doc-1: .*beze změny/)],
    });
  });

  it('odmítnutí u všech dokumentů: job skončí chybou, značky reclaimu zůstanou', async () => {
    const marker = `${RECLAIM_MARKER} (obnova 1/2)`;
    mocks.prisma.processingJob.findUnique.mockResolvedValue({
      status: 'running',
      errors: [marker],
    });
    mocks.createMessage.mockResolvedValue(response('', 'refusal'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.prisma.document.updateMany).not.toHaveBeenCalled();
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data.status).toBe('error');
    expect(lastJobUpdate.data.errors[0]).toBe(marker);
    expect(lastJobUpdate.data.errors).toHaveLength(3);
  });
});

describe('fix-contexts – rezervace kreditu (BIL-1)', () => {
  it('rezervuje před každým voláním; když kredit dojde, zbylé dokumenty nezpracuje', async () => {
    mocks.createMessage.mockResolvedValue(response('Nový kontext', 'end_turn'));
    billing.reserveCredits
      .mockImplementationOnce(
        async (p: { userId: string; amount: number; referenceId: string }) => ({
          ok: true,
          hold: { id: 'h1', userId: p.userId, amount: p.amount, referenceId: p.referenceId },
        }),
      )
      .mockResolvedValueOnce({ ok: false, required: 50_000, available: 100 });

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    // Druhý dokument se k modelu vůbec nedostal
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledTimes(1);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'error',
      currentStep: 'Nedostatečný kredit',
      // Nic neslibuje pokračování: kolik je opraveno a že nové spuštění opraví vše
      errors: [
        expect.stringMatching(
          /opraveno 1 z 2 kontextů; nové spuštění opraví všechny kontexty dokumentů svazku znovu$/,
        ),
      ],
      // Počet opravených dokumentů pro hlášku v UI
      completedPages: 1,
      // Kód pro lokalizovanou hlášku s výzvou k dobití
      errorCode: 'insufficient_credit',
    });
  });

  it('kredit blokovaný jiným jobem: job skončí credit_busy s počtem opravených, model nevolá', async () => {
    blockReservationsByOtherHolds(50_000, 60_000);

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).not.toHaveBeenCalled();
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'error',
      errorCode: 'credit_busy',
      currentStep: 'Kredit rezervovaný jiným zpracováním',
      completedPages: 0,
      errors: [
        expect.stringMatching(
          /^Kredit je dočasně rezervovaný.*opraveno 0 z 2 kontextů; nové spuštění opraví všechny kontexty dokumentů svazku znovu$/,
        ),
      ],
    });
  });

  it('bez kreditu na první dokument model nezavolá', async () => {
    refuseReservations(0);

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).not.toHaveBeenCalled();
  });
});

// Review 3. kolo: reclaim spustí job znovu se stejným jobId – dokumenty, za které
// už zaplatil, se nesmí volat znovu (vyúčtování by nic neodečetlo, platil by provozovatel)
describe('fix-contexts – opakovaný běh po reclaimu', () => {
  it('přeskočí dokumenty zaplacené v přerušeném běhu, ostatní opraví', async () => {
    billing.chargedReferenceIds.mockResolvedValue(new Set(['fix-context:job-f:doc-1']));
    mocks.createMessage.mockResolvedValue(response('Nový kontext 2', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(billing.chargedReferenceIds).toHaveBeenCalledWith('user-1', 'fix-context:job-f:');
    // Model jen pro doc-2
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(charges().map((c) => c.referenceId)).toEqual(['fix-context:job-f:doc-2']);
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledWith({
      where: { id: 'doc-2', context: 'starý kontext 2' },
      data: { context: 'Nový kontext 2' },
    });
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      completedPages: 2,
      // Poznámka, ať se z prvního běhu neztratí případná chyba
      errors: [`Dokument doc-1: ${FIX_CONTEXT_SKIPPED_NOTE}`],
    });
  });

  it('zastavení kvůli kreditu po reclaimu: přeskočené nepočítá jako opravené', async () => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: 'Kontext svazku',
      pages: [
        { document: { id: 'doc-1', context: 'k1', transcription: 't1' } },
        { document: { id: 'doc-2', context: 'k2', transcription: 't2' } },
        { document: { id: 'doc-3', context: 'k3', transcription: 't3' } },
      ],
    });
    // doc-1 zaplacený v přerušeném běhu, doc-2 se opraví, na doc-3 dojde kredit
    billing.chargedReferenceIds.mockResolvedValue(new Set(['fix-context:job-f:doc-1']));
    mocks.createMessage.mockResolvedValue(response('Nový kontext', 'end_turn'));
    billing.reserveCredits
      .mockImplementationOnce(
        async (p: { userId: string; amount: number; referenceId: string }) => ({
          ok: true,
          hold: { id: 'h1', userId: p.userId, amount: p.amount, referenceId: p.referenceId },
        }),
      )
      .mockResolvedValueOnce({ ok: false, required: 50_000, available: 100 });

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'error',
      errorCode: 'insufficient_credit',
      // Jen skutečně opravené v tomto běhu (dřív 2 = opravené + přeskočené)
      completedPages: 1,
      errors: [
        `Dokument doc-1: ${FIX_CONTEXT_SKIPPED_NOTE}`,
        expect.stringMatching(
          /opraveno 1 z 3 kontextů, přeskočeno \(zpracované už v přerušeném běhu.*\): 1; nové spuštění/,
        ),
      ],
    });
    // UI spočítá přeskočené z poznámek v errors
    expect(countFixContextSkipped(lastJobUpdate.data.errors)).toBe(1);
  });

  it('vše zaplacené už dřív: model nevolá, job neskončí chybou', async () => {
    billing.chargedReferenceIds.mockResolvedValue(
      new Set(['fix-context:job-f:doc-1', 'fix-context:job-f:doc-2']),
    );

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(charges()).toEqual([]);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data.status).toBe('completed');
    expect(lastJobUpdate.data.errors).toHaveLength(2);
  });

  it('přeskočený dokument se nepočítá jako úspěch: chyba u zbytku = job error', async () => {
    billing.chargedReferenceIds.mockResolvedValue(new Set(['fix-context:job-f:doc-1']));
    mocks.createMessage.mockResolvedValue(response('', 'refusal'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    // doc-1 přeskočen (není úspěch), doc-2 odmítnut → v tomto běhu nic opraveno
    expect(lastJobUpdate.data.status).toBe('error');
    expect(lastJobUpdate.data.errors).toEqual([
      `Dokument doc-1: ${FIX_CONTEXT_SKIPPED_NOTE}`,
      expect.stringMatching(/^Dokument doc-2: .*beze změny/),
    ]);
  });
});

// Audit 2026-12: dokumenty se načítají na začátku a job běží i desítky minut –
// ruční úprava kontextu z té doby má přednost před opravou od modelu.
describe('fix-contexts – souběžná ruční úprava kontextu', () => {
  it('kontext mezitím změněný: nepřepíše ho ani nezverzuje, job pokračuje a skončí completed', async () => {
    mocks.createMessage.mockResolvedValue(response('Nový kontext', 'end_turn'));
    // doc-1 mezitím ručně upraven (podmíněný zápis nenajde výchozí kontext)
    mocks.prisma.document.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.prisma.document.updateMany).toHaveBeenCalledTimes(2);
    // Verze jen pro doc-2
    expect(mocks.prisma.documentVersion.create).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.documentVersion.create.mock.calls[0]![0].data.documentId).toBe('doc-2');
    // Spotřeba obou volání se účtuje
    expect(charges()).toHaveLength(2);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      completedPages: 2,
      errors: [`Dokument doc-1: ${FIX_CONTEXT_CHANGED_NOTE}`],
    });
  });

  it('kolize čísla verze (P2002) transakci zopakuje', async () => {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: 'Kontext svazku',
      pages: [{ document: { id: 'doc-1', context: 'starý', transcription: 't1' } }],
    });
    mocks.createMessage.mockResolvedValue(response('Nový kontext', 'end_turn'));
    mocks.prisma.documentVersion.create
      .mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }))
      .mockResolvedValueOnce({});

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(2);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({ status: 'completed', errors: [] });
  });
});

// Audit 2026-12 (billing): selhaný odečet nesmí nechat smyčku volat model dál
describe('fix-contexts – selhání vyúčtování', () => {
  it('výsledek uloží, nevyúčtovanou položku zaloguje a další dokumenty nevolá', async () => {
    mocks.createMessage.mockResolvedValue(response('Nový kontext', 'end_turn'));
    billing.settleCreditHold.mockRejectedValueOnce(new Error('db down'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    // Druhý dokument se k modelu nedostal; první (zaplacený Anthropicu) je uložen
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledTimes(1);
    const unbilled = errorLog.mock.calls.find((c) => c[0] === '[Billing] UNBILLED_LLM_CALL');
    expect(JSON.parse(unbilled![1] as string)).toMatchObject({
      userId: 'user-1',
      jobId: 'job-f',
      referenceId: 'fix-context:job-f:doc-1',
      model: 'claude-sonnet-4-6',
      inputTokens: 300,
      outputTokens: 2048,
      error: 'db down',
    });
    errorLog.mockRestore();
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'error',
      currentStep: 'Odečet kreditu selhal',
      errors: [BILLING_FAILED_MESSAGE],
    });
  });
});

describe('fix-contexts – řízené ukončení workeru', () => {
  it('po rozpracovaném dokumentu vrátí job do fronty bez značky reclaimu', async () => {
    mocks.createMessage.mockImplementation(async () => {
      requestShutdown(); // signál přišel během volání modelu
      return response('Nový kontext', 'end_turn');
    });

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    // Rozpracovaný dokument doběhl včetně uložení, druhý se nevolá
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.processingJob.updateMany).toHaveBeenCalledWith({
      where: { id: 'job-f', status: 'running' },
      data: { status: 'queued', currentStep: SHUTDOWN_REQUEUED_STEP },
    });
    // Žádný závěrečný zápis stavu ani errors (značky reclaimu se nepřidávají)
    expect(mocks.prisma.processingJob.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: expect.anything() }) }),
    );
  });

  it('ukončení během posledního dokumentu: job se normálně dokončí', async () => {
    mocks.createMessage
      .mockResolvedValueOnce(response('Nový kontext 1', 'end_turn'))
      .mockImplementationOnce(async () => {
        requestShutdown();
        return response('Nový kontext 2', 'end_turn');
      });

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.prisma.processingJob.updateMany).not.toHaveBeenCalled();
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data.status).toBe('completed');
  });
});

// Dokument bez kontextu není co opravovat – model se pro něj nevolá, nic se
// nerezervuje ani neodečítá.
describe('fix-contexts – dokumenty bez kontextu', () => {
  function setDocuments(contexts: (string | null)[]): void {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: 'Kontext svazku',
      pages: contexts.map((context, i) => ({
        document: { id: `doc-${i + 1}`, context, transcription: `t${i + 1}`, translations: [] },
      })),
    });
  }

  it('prázdný kontext a kontext z mezer se přeskočí bez volání, rezervace a odečtu', async () => {
    setDocuments(['', ' \n\t ', 'starý kontext 3', null]);
    mocks.createMessage.mockResolvedValue(response('Nový kontext 3', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(billing.reserveCredits).toHaveBeenCalledTimes(1);
    expect(charges().map((c) => c.referenceId)).toEqual(['fix-context:job-f:doc-3']);
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledWith({
      where: { id: 'doc-3', context: 'starý kontext 3' },
      data: { context: 'Nový kontext 3' },
    });
    // Průběh počítá jen dokumenty, které se opravují
    expect(mocks.prisma.processingJob.update.mock.calls[1]![0].data).toMatchObject({
      totalPages: 1,
      completedPages: 0,
    });
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      currentStep: 'Hotovo',
      completedPages: 1,
      errors: [],
    });
  });

  it('žádný dokument nemá kontext: job skončí jako hotový, model se nezavolá', async () => {
    setDocuments(['', '   ']);

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(billing.reserveCredits).not.toHaveBeenCalled();
    expect(charges()).toEqual([]);
    expect(mocks.prisma.document.updateMany).not.toHaveBeenCalled();
    expect(mocks.prisma.processingJob.update.mock.calls[1]![0].data).toMatchObject({
      totalPages: 0,
      completedPages: 0,
    });
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      currentStep: 'Hotovo',
      completedPages: 0,
      errors: [],
    });
  });

  it('opakovaný běh: zaplacený dokument se přeskočí podle ledgeru, prázdný bez poznámky', async () => {
    setDocuments(['starý kontext 1', '', 'starý kontext 3']);
    mocks.createMessage.mockResolvedValue(response('Nový kontext 3', 'end_turn'));
    billing.chargedReferenceIds.mockResolvedValue(new Set(['fix-context:job-f:doc-1']));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(charges().map((c) => c.referenceId)).toEqual(['fix-context:job-f:doc-3']);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      completedPages: 2,
      errors: [`Dokument doc-1: ${FIX_CONTEXT_SKIPPED_NOTE}`],
    });
  });
});

// UI u překladu ukazuje `Translation.context || Document.context` – opravuje se
// proto kontext dokumentu i vlastní kontexty překladů, každý vlastním voláním.
describe('fix-contexts – vlastní kontexty překladů', () => {
  function setDocument(
    context: string | null,
    translations: { id: string; language: string; context: string | null }[],
  ): void {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: 'Kontext svazku',
      pages: [{ document: { id: 'doc-1', context, transcription: 't1', translations } }],
    });
  }

  const TRANSLATIONS = [
    { id: 'tr-cs', language: 'cs', context: null },
    { id: 'tr-en', language: 'en', context: 'old English context' },
    { id: 'tr-de', language: 'de', context: 'alter deutscher Kontext' },
    { id: 'tr-fr', language: 'fr', context: ' \n ' },
  ];

  it('překlady se načítají od nejstaršího (deterministické pořadí volání)', async () => {
    setDocument('starý kontext', TRANSLATIONS);
    mocks.createMessage.mockResolvedValue(response('Nový kontext', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    const query = mocks.prisma.collection.findUnique.mock.calls[0]![0];
    expect(query.include.pages.include.document.select.translations).toEqual({
      select: { id: true, language: true, context: true },
      orderBy: { createdAt: 'asc' },
    });
  });

  it('opraví kontext dokumentu i každý neprázdný kontext překladu: volání, odečty, zápisy, verze', async () => {
    setDocument('starý kontext', TRANSLATIONS);
    mocks.createMessage
      .mockResolvedValueOnce(response('Nový kontext', 'end_turn'))
      .mockResolvedValueOnce(response('New English context', 'end_turn'))
      .mockResolvedValueOnce(response('Neuer deutscher Kontext', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    // Tři volání (prázdný kontext fr se nepočítá), každé s vlastní rezervací a odečtem
    expect(mocks.createMessage).toHaveBeenCalledTimes(3);
    expect(billing.reserveCredits).toHaveBeenCalledTimes(3);
    expect(charges().map((c) => c.referenceId)).toEqual([
      // Kontext dokumentu drží původní tvar (idempotence rozpracovaných jobů)
      'fix-context:job-f:doc-1',
      'fix-context:job-f:doc-1:en',
      'fix-context:job-f:doc-1:de',
    ]);
    expect(charges().map((c) => c.description)).toEqual([
      'Oprava kontextu dokumentu doc-1 [Svazek]',
      'Oprava kontextu překladu (en) dokumentu doc-1 [Svazek]',
      'Oprava kontextu překladu (de) dokumentu doc-1 [Svazek]',
    ]);

    // Do modelu jde opravovaný kontext s pokynem k jeho jazyku
    const prompts = mocks.createMessage.mock.calls.map(
      ([params]) => (params as { messages: { content: string }[] }).messages[0]!.content,
    );
    expect(prompts[0]).toContain('starý kontext');
    // Český kontext dokumentu: znění bez pokynu k jazyku (beze změny)
    expect(prompts[0]).not.toContain('Write it in');
    expect(prompts[1]).toContain('old English context');
    expect(prompts[1]).not.toContain('starý kontext');
    expect(prompts[1]).toContain('Write it in English');
    expect(prompts[2]).toContain('alter deutscher Kontext');
    expect(prompts[2]).toContain('Write it in German');

    // Podmíněné zápisy tam, odkud se kontext zobrazuje
    expect(mocks.prisma.document.updateMany.mock.calls).toEqual([
      [{ where: { id: 'doc-1', context: 'starý kontext' }, data: { context: 'Nový kontext' } }],
    ]);
    expect(mocks.prisma.translation.updateMany.mock.calls).toEqual([
      [
        {
          where: { id: 'tr-en', context: 'old English context' },
          data: { context: 'New English context' },
        },
      ],
      [
        {
          where: { id: 'tr-de', context: 'alter deutscher Kontext' },
          data: { context: 'Neuer deutscher Kontext' },
        },
      ],
    ]);
    // Verze: kontext překladu pod polem context:<jazyk>
    expect(
      mocks.prisma.documentVersion.create.mock.calls.map(([arg]) => [
        (arg as { data: { field: string; content: string } }).data.field,
        (arg as { data: { field: string; content: string } }).data.content,
      ]),
    ).toEqual([
      ['context', 'starý kontext'],
      ['context:en', 'old English context'],
      ['context:de', 'alter deutscher Kontext'],
    ]);

    // Průběh počítá kontexty (volání), ne dokumenty
    const totals = mocks.prisma.processingJob.update.mock.calls
      .map(([arg]) => (arg as { data: { totalPages?: number } }).data.totalPages)
      .filter((n) => n !== undefined);
    expect(totals).toEqual([3]);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      completedPages: 3,
      errors: [],
    });
  });

  it('dokument s prázdným kontextem, ale s vlastním kontextem překladu: opraví jen ten', async () => {
    setDocument('', [{ id: 'tr-en', language: 'en', context: 'old English context' }]);
    mocks.createMessage.mockResolvedValue(response('New English context', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(charges().map((c) => c.referenceId)).toEqual(['fix-context:job-f:doc-1:en']);
    expect(mocks.prisma.document.updateMany).not.toHaveBeenCalled();
    expect(mocks.prisma.translation.updateMany).toHaveBeenCalledTimes(1);
  });

  it('opakovaný běh: zaplacený kontext překladu se přeskočí, nezaplacený opraví', async () => {
    setDocument('starý kontext', TRANSLATIONS);
    billing.chargedReferenceIds.mockResolvedValue(
      new Set(['fix-context:job-f:doc-1', 'fix-context:job-f:doc-1:en']),
    );
    mocks.createMessage.mockResolvedValue(response('Neuer deutscher Kontext', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(charges().map((c) => c.referenceId)).toEqual(['fix-context:job-f:doc-1:de']);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data.errors).toEqual([
      `Dokument doc-1: ${FIX_CONTEXT_SKIPPED_NOTE}`,
      `Dokument doc-1 (kontext překladu en): ${FIX_CONTEXT_SKIPPED_NOTE}`,
    ]);
    expect(countFixContextSkipped(lastJobUpdate.data.errors)).toBe(2);
    expect(lastJobUpdate.data).toMatchObject({ status: 'completed', completedPages: 3 });
  });

  it('kontext překladu mezitím ručně upravený: nepřepíše ho ani nezverzuje', async () => {
    setDocument('', [{ id: 'tr-en', language: 'en', context: 'old English context' }]);
    mocks.prisma.translation.updateMany.mockResolvedValue({ count: 0 });
    mocks.createMessage.mockResolvedValue(response('New English context', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.prisma.documentVersion.create).not.toHaveBeenCalled();
    // Spotřeba vznikla – odečet zůstává
    expect(charges()).toHaveLength(1);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      errors: [`Dokument doc-1 (kontext překladu en): ${FIX_CONTEXT_CHANGED_NOTE}`],
    });
  });

  it('kredit dojde mezi kontexty téhož dokumentu: zbylé kontexty se nevolají', async () => {
    setDocument('starý kontext', TRANSLATIONS);
    mocks.createMessage.mockResolvedValue(response('Nový kontext', 'end_turn'));
    billing.reserveCredits
      .mockImplementationOnce(
        async (p: { userId: string; amount: number; referenceId: string }) => ({
          ok: true,
          hold: { id: 'h1', userId: p.userId, amount: p.amount, referenceId: p.referenceId },
        }),
      )
      .mockResolvedValueOnce({ ok: false, required: 50_000, available: 100 });

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.translation.updateMany).not.toHaveBeenCalled();
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'error',
      errorCode: 'insufficient_credit',
      completedPages: 1,
      errors: [expect.stringMatching(/opraveno 1 z 3 kontextů; nové spuštění/)],
    });
  });

  it('fixTargets: jazyk překladu mimo seznam → bez pokynu k jazyku, odečet podle kódu', () => {
    expect(
      fixTargets('job-f', [
        {
          id: 'doc-1',
          context: null,
          transcription: 't',
          translations: [{ id: 'tr-pl', language: 'pl', context: 'kontekst' }],
        },
      ]),
    ).toEqual([
      {
        documentId: 'doc-1',
        places: [
          {
            translation: { id: 'tr-pl', language: 'pl' },
            label: 'Dokument doc-1 (kontext překladu pl)',
          },
        ],
        context: 'kontekst',
        transcription: 't',
        language: undefined,
        referenceId: 'fix-context:job-f:doc-1:pl',
        label: 'Dokument doc-1 (kontext překladu pl)',
      },
    ]);
  });
});

// Agentní OCR (`ais submit`) ukládá tentýž kontext do dokumentu i do překladu –
// dvě volání by platila dvakrát za tentýž text.
describe('fix-contexts – tentýž text kontextu na víc místech dokumentu', () => {
  function setDocument(
    context: string | null,
    translations: { id: string; language: string; context: string | null }[],
  ): void {
    mocks.prisma.collection.findUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      name: 'Svazek',
      context: 'Kontext svazku',
      pages: [{ document: { id: 'doc-1', context, transcription: 't1', translations } }],
    });
  }

  const SAME = [{ id: 'tr-de', language: 'de', context: 'Gleicher Kontext' }];

  it('jedno volání, jedna rezervace a odečet pod ID kontextu dokumentu, zápis do obou míst s verzemi', async () => {
    setDocument('Gleicher Kontext', SAME);
    mocks.createMessage.mockResolvedValue(response('Neuer Kontext', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(billing.reserveCredits).toHaveBeenCalledTimes(1);
    expect(charges().map((c) => c.referenceId)).toEqual(['fix-context:job-f:doc-1']);
    // Jazyk výstupu podle překladu, který text má jako vlastní kontext
    const prompt = (mocks.createMessage.mock.calls[0]![0] as { messages: { content: string }[] })
      .messages[0]!.content;
    expect(prompt).toContain('Write it in German');

    // Oba zápisy podmíněné, v jedné transakci, verze navazují
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.document.updateMany).toHaveBeenCalledWith({
      where: { id: 'doc-1', context: 'Gleicher Kontext' },
      data: { context: 'Neuer Kontext' },
    });
    expect(mocks.prisma.translation.updateMany).toHaveBeenCalledWith({
      where: { id: 'tr-de', context: 'Gleicher Kontext' },
      data: { context: 'Neuer Kontext' },
    });
    expect(
      mocks.prisma.documentVersion.create.mock.calls.map(([arg]) => {
        const { field, version, content } = (
          arg as { data: { field: string; version: number; content: string } }
        ).data;
        return [field, version, content];
      }),
    ).toEqual([
      ['context', 4, 'Gleicher Kontext'],
      ['context:de', 5, 'Gleicher Kontext'],
    ]);

    const totals = mocks.prisma.processingJob.update.mock.calls
      .map(([arg]) => (arg as { data: { totalPages?: number } }).data.totalPages)
      .filter((n) => n !== undefined);
    expect(totals).toEqual([1]);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      completedPages: 1,
      errors: [],
    });
  });

  it('opakovaný běh (reclaim): zaplacený sloučený cíl se nevolá ani neplatí znovu', async () => {
    setDocument('Gleicher Kontext', SAME);
    billing.chargedReferenceIds.mockResolvedValue(new Set(['fix-context:job-f:doc-1']));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(charges()).toEqual([]);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    // Jedna poznámka na cíl (volání)
    expect(lastJobUpdate.data.errors).toEqual([`Dokument doc-1: ${FIX_CONTEXT_SKIPPED_NOTE}`]);
  });

  it('jedno z míst mezitím ručně upravené: druhé se opraví, k upravenému poznámka', async () => {
    setDocument('Gleicher Kontext', SAME);
    mocks.prisma.translation.updateMany.mockResolvedValue({ count: 0 });
    mocks.createMessage.mockResolvedValue(response('Neuer Kontext', 'end_turn'));

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.prisma.document.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.documentVersion.create).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.documentVersion.create.mock.calls[0]![0].data.field).toBe('context');
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({
      status: 'completed',
      errors: [`Dokument doc-1 (kontext překladu de): ${FIX_CONTEXT_CHANGED_NOTE}`],
    });
  });

  it('kolize čísla verze (P2002) zopakuje celou transakci se všemi místy', async () => {
    setDocument('Gleicher Kontext', SAME);
    mocks.createMessage.mockResolvedValue(response('Neuer Kontext', 'end_turn'));
    mocks.prisma.documentVersion.create
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }))
      .mockResolvedValue({});

    await handleFixContexts('job-f', { collectionId: 'col-1', userId: 'user-1' });

    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(charges()).toHaveLength(1);
    const lastJobUpdate = mocks.prisma.processingJob.update.mock.calls.at(-1)![0];
    expect(lastJobUpdate.data).toMatchObject({ status: 'completed', errors: [] });
  });

  describe('fixTargets – slučování a jazyk', () => {
    const doc = (
      context: string | null,
      translations: { id: string; language: string; context: string | null }[],
    ): Parameters<typeof fixTargets>[1] => [
      { id: 'doc-1', context, transcription: 't', translations },
    ];
    const summary = (targets: ReturnType<typeof fixTargets>): unknown[] =>
      targets.map((t) => ({
        ref: t.referenceId,
        language: t.language,
        places: t.places.map((p) => p.translation?.language ?? 'document'),
      }));

    it('agentní OCR: kontext dokumentu = kontext jediného překladu → jeden cíl v jazyce překladu', () => {
      expect(
        summary(fixTargets('j', doc('X', [{ id: 'a', language: 'cs', context: 'X' }]))),
      ).toEqual([{ ref: 'fix-context:j:doc-1', language: 'cs', places: ['document', 'cs'] }]);
    });

    it('jazyk překladu má přednost před odvozeným jazykem kontextu dokumentu', () => {
      // en nemá vlastní kontext → odvozený jazyk kontextu dokumentu by byl en;
      // tentýž text má ale jako vlastní kontext český překlad
      expect(
        summary(
          fixTargets(
            'j',
            doc('X', [
              { id: 'a', language: 'en', context: null },
              { id: 'b', language: 'cs', context: 'X' },
            ]),
          ),
        ),
      ).toEqual([{ ref: 'fix-context:j:doc-1', language: 'cs', places: ['document', 'cs'] }]);
    });

    it('shodný text u dvou překladů bez kontextu dokumentu: jeden cíl, ID a jazyk nejstaršího', () => {
      expect(
        summary(
          fixTargets(
            'j',
            doc('', [
              { id: 'a', language: 'de', context: 'X' },
              { id: 'b', language: 'en', context: 'X' },
            ]),
          ),
        ),
      ).toEqual([{ ref: 'fix-context:j:doc-1:de', language: 'de', places: ['de', 'en'] }]);
    });

    it('překlad mimo seznam jazyků jazyk neurčí – platí další překlad se shodným textem', () => {
      expect(
        summary(
          fixTargets(
            'j',
            doc('X', [
              { id: 'a', language: 'pl', context: 'X' },
              { id: 'b', language: 'de', context: 'X' },
            ]),
          ),
        ),
      ).toEqual([{ ref: 'fix-context:j:doc-1', language: 'de', places: ['document', 'pl', 'de'] }]);
    });

    it('texty lišící se jen bílými znaky se neslučují (podmíněný zápis porovnává přesný text)', () => {
      expect(
        summary(fixTargets('j', doc('X', [{ id: 'a', language: 'de', context: 'X\n' }]))),
      ).toEqual([
        { ref: 'fix-context:j:doc-1', language: undefined, places: ['document'] },
        { ref: 'fix-context:j:doc-1:de', language: 'de', places: ['de'] },
      ]);
    });

    it('shodný text v různých dokumentech se neslučuje', () => {
      const targets = fixTargets('j', [
        { id: 'doc-1', context: 'X', transcription: 't', translations: [] },
        { id: 'doc-2', context: 'X', transcription: 't', translations: [] },
      ]);
      expect(targets.map((t) => t.referenceId)).toEqual([
        'fix-context:j:doc-1',
        'fix-context:j:doc-2',
      ]);
    });
  });
});

describe('documentContextLanguage – jazyk kontextu dokumentu', () => {
  it.each([
    ['jediný překlad (z OCR)', [{ language: 'de', context: null }], 'de'],
    [
      'původní překlad + překlad do dalšího jazyka s vlastním kontextem',
      [
        { language: 'cs', context: null },
        { language: 'en', context: 'Translated context' },
      ],
      'cs',
    ],
    [
      'prázdný vlastní kontext se bere jako žádný',
      [
        { language: 'en', context: '' },
        { language: 'cs', context: 'Přeložený kontext' },
      ],
      'en',
    ],
    ['bez překladu', [], undefined],
    ['překlady nenačtené', undefined, undefined],
    [
      'dva překlady bez vlastního kontextu (regenerace do jiného jazyka)',
      [
        { language: 'cs', context: null },
        { language: 'de', context: null },
      ],
      undefined,
    ],
    [
      'všechny překlady mají vlastní kontext',
      [
        { language: 'cs', context: 'a' },
        { language: 'en', context: 'b' },
      ],
      undefined,
    ],
    ['jazyk mimo seznam', [{ language: 'pl', context: null }], undefined],
  ] as const)('%s', (_name, translations, expected) => {
    expect(documentContextLanguage(translations)).toBe(expected);
  });
});
