import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Mocks ────────────────────────────────────────────────

const mockPageFindMany = vi.fn();
const mockPageUpdateMany = vi.fn();
const mockProcessingJobFindFirst = vi.fn();
const mockProcessingJobCreate = vi.fn();
const mockDocumentFindMany = vi.fn();

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    page: {
      findMany: (...args: unknown[]) => mockPageFindMany(...args),
      updateMany: (...args: unknown[]) => mockPageUpdateMany(...args),
    },
    processingJob: {
      findFirst: (...args: unknown[]) => mockProcessingJobFindFirst(...args),
      create: (...args: unknown[]) => mockProcessingJobCreate(...args),
    },
    // Zdroje deduplikace pro předběžnou kontrolu kreditu
    document: { findMany: (...args: unknown[]) => mockDocumentFindMany(...args) },
  },
}));

vi.mock('@/lib/auth', () => ({
  requireUserId: vi.fn().mockResolvedValue('test-user-id'),
}));

const mockGetOwnedCollection = vi.fn();
vi.mock('@/lib/infrastructure/authz', () => ({
  getOwnedCollection: (...args: unknown[]) => mockGetOwnedCollection(...args),
}));

vi.mock('@/lib/infrastructure/billing', () => ({
  checkBalance: vi.fn().mockResolvedValue({
    balance: 1_000_000,
    reserved: 0,
    available: 1_000_000,
    required: 1,
    sufficient: true,
  }),
  deductTokensIfSufficient: vi.fn().mockResolvedValue({ success: true, balance: 999_000 }),
}));

// ── Helpers ──────────────────────────────────────────────

// Hlavička x-locale simuluje český frontend – API podle ní volí jazyk hlášek.
function makeRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/pages/process', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'x-locale': 'cs' },
  });
}

// ── Import route handler (after mocks) ──────────────────

import { POST } from '@/app/api/pages/process/route';
import { ocrBatchReservationCredits } from '@ai-sedlacek/ocr';
import {
  LLM_MAX_TOKENS,
  TEXT_MODEL,
  creditsForUsage,
  reservationCredits,
} from '@ai-sedlacek/shared';

// ── Tests ────────────────────────────────────────────────

describe('POST /api/pages/process', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPageUpdateMany.mockResolvedValue({ count: 0 });
    mockProcessingJobFindFirst.mockResolvedValue(null); // No running job
    mockProcessingJobCreate.mockResolvedValue({ id: 'job-123', status: 'queued' });
    mockDocumentFindMany.mockResolvedValue([]);
    mockGetOwnedCollection.mockImplementation((userId: string, id: string) =>
      Promise.resolve({ id, userId }),
    );
    // Default: ownership check returns matching pages
    mockPageFindMany.mockImplementation((args: Record<string, unknown>) => {
      const where = args?.where as Record<string, unknown> | undefined;
      if (where?.userId && where?.id) {
        const idFilter = where.id as { in?: string[] };
        if (idFilter.in) {
          return Promise.resolve(idFilter.in.map((id: string) => ({ id, collectionId: null })));
        }
      }
      return Promise.resolve([]);
    });
  });

  it('returns 400 when pageIds is missing', async () => {
    const res = await POST(makeRequest({ language: 'cs' }));

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe('Chybí pageIds');
  });

  it('returns 400 when pageIds is empty array', async () => {
    const res = await POST(makeRequest({ pageIds: [] }));

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe('pageIds musí být neprázdné pole');
  });

  it('returns 409 when a job is already running for the same collection', async () => {
    // Pages must have a collectionId for the 409 check to trigger
    mockPageFindMany.mockResolvedValue([{ id: 'page-1', collectionId: 'col-1' }]);
    mockProcessingJobFindFirst.mockResolvedValue({ id: 'existing-job' });

    const res = await POST(makeRequest({ pageIds: ['page-1'], collectionId: 'col-1' }));

    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toBe('Pro tento svazek již probíhá zpracování');
    expect(json.jobId).toBe('existing-job');
  });

  it('creates a queued ProcessingJob in DB', async () => {
    const res = await POST(makeRequest({ pageIds: ['page-1', 'page-2'] }));

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.jobId).toBe('job-123');

    // Verify ProcessingJob was created with status 'queued'
    expect(mockProcessingJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'test-user-id',
          status: 'queued',
          totalPages: 2,
          pageIds: ['page-1', 'page-2'],
          language: 'cs',
          mode: 'transcribe+translate',
        }),
      }),
    );

    // Verify pages were set to processing
    expect(mockPageUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['page-1', 'page-2'] }, status: { notIn: ['blank', 'archived'] } },
      data: { status: 'processing', errorMessage: null },
    });
  });

  it('defaults target language to cs when not provided', async () => {
    await POST(makeRequest({ pageIds: ['page-1'] }));

    expect(mockProcessingJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          language: 'cs',
        }),
      }),
    );
  });

  it('uses provided language', async () => {
    await POST(makeRequest({ pageIds: ['page-1'], language: 'en' }));

    expect(mockProcessingJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          language: 'en',
        }),
      }),
    );
  });

  it('handles translate-only mode', async () => {
    await POST(makeRequest({ pageIds: ['page-1'], mode: 'translate' }));

    expect(mockProcessingJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          mode: 'translate',
        }),
      }),
    );
  });

  it('returns 409 when the same pages are already in a running job (no collection)', async () => {
    mockProcessingJobFindFirst.mockImplementation((args: { where: Record<string, unknown> }) =>
      Promise.resolve('pageIds' in args.where ? { id: 'job-running' } : null),
    );

    const res = await POST(makeRequest({ pageIds: ['page-1'] }));

    expect(res.status).toBe(409);
    expect((await res.json()).jobId).toBe('job-running');
    expect(mockProcessingJobCreate).not.toHaveBeenCalled();
  });

  it('returns 404 for archived pages and does not touch them', async () => {
    mockPageFindMany.mockResolvedValue([{ id: 'page-1', collectionId: null, status: 'archived' }]);

    const res = await POST(makeRequest({ pageIds: ['page-1'] }));

    expect(res.status).toBe(404);
    expect(mockProcessingJobCreate).not.toHaveBeenCalled();
    expect(mockPageUpdateMany).not.toHaveBeenCalled();
  });

  it('returns 404 when collectionId belongs to another user', async () => {
    mockGetOwnedCollection.mockResolvedValue(null);

    const res = await POST(makeRequest({ pageIds: ['page-1'], collectionId: 'foreign-col' }));

    expect(res.status).toBe(404);
    expect(mockGetOwnedCollection).toHaveBeenCalledWith('test-user-id', 'foreign-col');
    expect(mockProcessingJobCreate).not.toHaveBeenCalled();
  });

  it('stores regenerate flag in jobData', async () => {
    const res = await POST(makeRequest({ pageIds: ['page-1'], regenerate: true }));

    expect(res.status).toBe(200);
    const data = mockProcessingJobCreate.mock.calls[0]![0].data as { jobData: string | null };
    expect(JSON.parse(data.jobData!)).toEqual({ regenerate: true });
  });

  it('does not set jobData for ordinary processing', async () => {
    await POST(makeRequest({ pageIds: ['page-1'] }));

    const data = mockProcessingJobCreate.mock.calls[0]![0].data as { jobData: string | null };
    expect(data.jobData).toBeNull();
  });

  it('returns 404 (not 403) when some pages do not belong to the user', async () => {
    mockPageFindMany.mockResolvedValue([{ id: 'page-1' }]); // Only page-1 owned

    const res = await POST(makeRequest({ pageIds: ['page-1', 'page-999'] }));

    // 403 by prozradilo, že cizí ID existuje.
    expect(res.status).toBe(404);
    const json = await res.json();
    expect(json.error).toBe('Stránka nenalezena');
  });

  it('returns 400 when pageIds contains a non-string and queries nothing', async () => {
    const res = await POST(makeRequest({ pageIds: ['page-1', { not: 'x' }] }));

    expect(res.status).toBe(400);
    expect(mockPageFindMany).not.toHaveBeenCalled();
  });

  it('returns 400 for more than 10 000 pageIds and queries nothing', async () => {
    const pageIds = Array.from({ length: 10_001 }, (_, i) => `page-${i}`);

    const res = await POST(makeRequest({ pageIds }));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Najednou lze poslat nejvýše 10000 stránek');
    expect(mockPageFindMany).not.toHaveBeenCalled();
  });

  it('returns 402 when balance is insufficient', async () => {
    const { checkBalance } = await import('@/lib/infrastructure/billing');
    vi.mocked(checkBalance).mockResolvedValueOnce({
      balance: 0,
      reserved: 0,
      available: 0,
      required: 600_000,
      sufficient: false,
    });

    const res = await POST(makeRequest({ pageIds: ['page-1'] }));

    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json.code).toBe('insufficient_credit');
    expect(json.error).toMatch(
      /^Nedostatečný kredit – akce potřebuje volných alespoň 600\s000 tokenů/,
    );
    // Předběžná kontrola počítá s rezervací maximální ceny aspoň jedné stránky
    // (16k + 8k výstupních tokenů × $20 za 1M u Opus 5.5 → ≥ 441 600 kreditů)
    expect(vi.mocked(checkBalance).mock.calls[0]![1]).toBeGreaterThanOrEqual(441_600);
  });

  it('kredit blokovaný jiným běžícím zpracováním: 409 credit_busy, ne 402 (dobíjet netřeba)', async () => {
    const { checkBalance } = await import('@/lib/infrastructure/billing');
    vi.mocked(checkBalance).mockResolvedValueOnce({
      balance: 900_000,
      reserved: 800_000,
      available: 100_000,
      required: 600_000,
      sufficient: false,
    });

    const res = await POST(makeRequest({ pageIds: ['page-1'] }));

    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.code).toBe('credit_busy');
    expect(json.error).toBe(
      'Kredit je dočasně rezervovaný jiným běžícím zpracováním – spusťte akci znovu po jeho dokončení.',
    );
    expect(mockProcessingJobCreate).not.toHaveBeenCalled();
  });

  // ── Předběžná kontrola kreditu podle toho, co job opravdu udělá (review) ──
  describe('předběžná kontrola kreditu', () => {
    const OCR_PAGE = ocrBatchReservationCredits(1, '', 'transcribe+translate');
    const TRANSLATION = reservationCredits([TEXT_MODEL], 0, LLM_MAX_TOKENS.translateDocument);

    function pages(list: Record<string, unknown>[]): void {
      mockPageFindMany.mockResolvedValue(
        list.map((p) => ({
          collectionId: null,
          status: 'pending',
          hash: `h-${p.id}`,
          document: null,
          ...p,
        })),
      );
    }

    async function checkBalanceMock(): Promise<ReturnType<typeof vi.fn>> {
      const { checkBalance } = await import('@/lib/infrastructure/billing');
      return vi.mocked(checkBalance) as unknown as ReturnType<typeof vi.fn>;
    }

    it('běžící job dostane přednost: 409 s jobId, ne 402', async () => {
      mockProcessingJobFindFirst.mockResolvedValue({ id: 'job-running' });
      const checkBalance = await checkBalanceMock();

      const res = await POST(makeRequest({ pageIds: ['page-1'] }));

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ jobId: 'job-running' });
      expect(checkBalance).not.toHaveBeenCalled();
    });

    it('jen překlad do dalšího jazyka: stačí rezervace překladu, ne OCR', async () => {
      pages([{ id: 'page-1', document: { translations: [{ language: 'cs' }] } }]);
      const checkBalance = await checkBalanceMock();

      const res = await POST(makeRequest({ pageIds: ['page-1'], language: 'en' }));

      expect(res.status).toBe(200);
      expect(checkBalance.mock.calls[0]![1]).toBe(TRANSLATION);
      expect(TRANSLATION).toBeLessThan(OCR_PAGE);
    });

    it('stránky už přeložené do cílového jazyka: žádná kontrola kreditu', async () => {
      pages([{ id: 'page-1', document: { translations: [{ language: 'cs' }] } }]);
      const checkBalance = await checkBalanceMock();

      const res = await POST(makeRequest({ pageIds: ['page-1'], language: 'cs' }));

      expect(res.status).toBe(200);
      expect(checkBalance).not.toHaveBeenCalled();
    });

    it('deduplikovaná stránka: stačí cena kopie (zdroj jen vlastní, z API)', async () => {
      pages([{ id: 'page-1', hash: 'same' }]);
      mockDocumentFindMany.mockResolvedValue([
        { hash: 'same', model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 500 },
      ]);
      const checkBalance = await checkBalanceMock();

      const res = await POST(makeRequest({ pageIds: ['page-1'] }));

      expect(res.status).toBe(200);
      expect(checkBalance.mock.calls[0]![1]).toBe(creditsForUsage('claude-opus-5-5', 1000, 500));
      expect(mockDocumentFindMany.mock.calls[0]![0].where).toMatchObject({
        hash: { in: ['same'] },
        page: { userId: 'test-user-id', status: { not: 'archived' } },
        model: { notIn: ['claude-cli', 'claude-agent-cli'] },
        outputTokens: { gt: 0 },
      });
    });

    it('regenerace stránky s dokumentem potřebuje rezervaci OCR', async () => {
      pages([{ id: 'page-1', document: { translations: [{ language: 'cs' }] } }]);
      const checkBalance = await checkBalanceMock();

      await POST(makeRequest({ pageIds: ['page-1'], regenerate: true }));

      expect(checkBalance.mock.calls[0]![1]).toBe(OCR_PAGE);
    });
  });
});
