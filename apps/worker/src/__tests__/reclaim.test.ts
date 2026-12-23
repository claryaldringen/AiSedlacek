import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  prisma: {
    processingJob: { findMany: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
    page: { updateMany: vi.fn() },
  },
}));

vi.mock('@ai-sedlacek/db', () => ({ prisma: mocks.prisma }));
vi.mock('@ai-sedlacek/db/billing', async () => (await import('./billing-mock')).billingModule());

import {
  reclaimStuckJobs,
  countReclaims,
  errorsKeepingReclaimMarkers,
  MAX_RECLAIMS,
  RECLAIM_MARKER,
} from '../lib/reclaim';
import { billing, resetBillingMock } from './billing-mock';

beforeEach(() => {
  vi.clearAllMocks();
  resetBillingMock();
  mocks.prisma.processingJob.update.mockResolvedValue({});
  mocks.prisma.page.updateMany.mockResolvedValue({ count: 0 });
});

describe('reclaimStuckJobs (PERF-1)', () => {
  it('vrátí osiřelý job do fronty a zapíše značku pokusu', async () => {
    mocks.prisma.processingJob.findMany.mockResolvedValue([
      { id: 'job-1', pageIds: ['p1', 'p2'], errors: [] },
    ]);

    await reclaimStuckJobs(true);

    expect(mocks.prisma.processingJob.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: expect.objectContaining({
        status: 'queued',
        errors: { push: `${RECLAIM_MARKER} (obnova 1/${MAX_RECLAIMS})` },
      }),
    });
    expect(mocks.prisma.page.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['p1', 'p2'] }, status: 'processing' },
      data: { status: 'pending', errorMessage: null },
    });
    // Stránka s dokumentem (přerušená regenerace) se vrací do done, ne pending
    expect(mocks.prisma.page.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['p1', 'p2'] }, status: 'processing', document: { isNot: null } },
      data: { status: 'done', errorMessage: null },
    });
    // Rezervace kreditu přerušeného jobu se uvolní (BIL-1) – i prošlé rezervace webu
    expect(billing.releaseJobHolds).toHaveBeenCalledWith(['job-1']);
    expect(billing.releaseExpiredHolds).toHaveBeenCalled();
    // Při startu se uvolní rezervace všech jobů (i zrušených a chybových)
    expect(billing.releaseAllJobHolds).toHaveBeenCalledTimes(1);
  });

  it('periodický úklid rezervace ostatních jobů nechává', async () => {
    mocks.prisma.processingJob.findMany.mockResolvedValue([]);

    await reclaimStuckJobs(false);

    expect(billing.releaseAllJobHolds).not.toHaveBeenCalled();
  });

  it('periodický úklid vynechá job, který v tomto procesu ještě běží', async () => {
    mocks.prisma.processingJob.findMany.mockResolvedValue([
      { id: 'job-active', pageIds: ['p1'], errors: [] },
      { id: 'job-orphan', pageIds: ['p2'], errors: [] },
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await reclaimStuckJobs(false, new Set(['job-active']));

    warn.mockRestore();
    // Do fronty jde jen osiřelý job; běžícímu se nesahá na stav, stránky ani rezervace
    expect(mocks.prisma.processingJob.update).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.processingJob.update.mock.calls[0]![0].where).toEqual({ id: 'job-orphan' });
    expect(billing.releaseJobHolds).toHaveBeenCalledWith(['job-orphan']);
    expect(mocks.prisma.page.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['p2'] }, status: 'processing' } }),
    );
  });

  it('periodický úklid bez osiřelých jobů (jen běžící) nedělá nic', async () => {
    mocks.prisma.processingJob.findMany.mockResolvedValue([
      { id: 'job-active', pageIds: ['p1'], errors: [] },
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await reclaimStuckJobs(false, new Set(['job-active']));

    warn.mockRestore();
    expect(mocks.prisma.processingJob.update).not.toHaveBeenCalled();
    expect(billing.releaseJobHolds).not.toHaveBeenCalled();
    expect(mocks.prisma.page.updateMany).not.toHaveBeenCalled();
  });

  it('startovní úklid množinu běžících jobů ignoruje (při startu nic neběží)', async () => {
    mocks.prisma.processingJob.findMany.mockResolvedValue([
      { id: 'job-1', pageIds: ['p1'], errors: [] },
    ]);

    await reclaimStuckJobs(true, new Set(['job-1']));

    expect(mocks.prisma.processingJob.update).toHaveBeenCalledTimes(1);
  });

  it('při startu uvolní rezervace jobů, i když žádný job neběží', async () => {
    mocks.prisma.processingJob.findMany.mockResolvedValue([]);

    await reclaimStuckJobs(true);

    expect(billing.releaseAllJobHolds).toHaveBeenCalledTimes(1);
  });

  it('chyba úklidu rezervací obnovu jobů nezastaví', async () => {
    billing.releaseExpiredHolds.mockRejectedValue(new Error('DB down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.prisma.processingJob.findMany.mockResolvedValue([
      { id: 'job-1', pageIds: ['p1'], errors: [] },
    ]);

    await reclaimStuckJobs(true);

    expect(mocks.prisma.processingJob.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'job-1' } }),
    );
  });

  it('job opakovaně shazující worker už znovu nespustí, ale označí jako chybný', async () => {
    const errors = Array.from(
      { length: MAX_RECLAIMS },
      (_, i) => `${RECLAIM_MARKER} (obnova ${i + 1}/${MAX_RECLAIMS})`,
    );
    mocks.prisma.processingJob.findMany.mockResolvedValue([
      { id: 'job-oom', pageIds: ['p1'], errors },
    ]);

    await reclaimStuckJobs(true);

    expect(mocks.prisma.processingJob.update).toHaveBeenCalledTimes(1);
    const { where, data } = mocks.prisma.processingJob.update.mock.calls[0]![0];
    expect(where).toEqual({ id: 'job-oom' });
    expect(data.status).toBe('error');
    expect(data.errors.push).toMatch(/přerušeno pádem workeru/);
    // Stránky se i tak vrátí z `processing`, aby šly zpracovat znovu
    expect(mocks.prisma.page.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['p1'] }, status: 'processing' },
      data: { status: 'pending', errorMessage: null },
    });
  });

  it('bez osiřelých jobů nic nemění', async () => {
    mocks.prisma.processingJob.findMany.mockResolvedValue([]);
    await reclaimStuckJobs(false);
    expect(mocks.prisma.processingJob.update).not.toHaveBeenCalled();
    expect(mocks.prisma.page.updateMany).not.toHaveBeenCalled();
  });

  it('countReclaims počítá jen značky reclaimu, ne ostatní chyby', () => {
    expect(countReclaims(['Stránka p1: chyba', `${RECLAIM_MARKER} (obnova 1/2)`])).toBe(1);
    expect(countReclaims([])).toBe(0);
  });
});

describe('errorsKeepingReclaimMarkers', () => {
  it('k novým chybám přidá značky reclaimu z DB, ostatní staré chyby zahodí', async () => {
    const marker = `${RECLAIM_MARKER} (obnova 1/${MAX_RECLAIMS})`;
    mocks.prisma.processingJob.findUnique.mockResolvedValue({
      errors: [marker, 'Stránka p1: stará chyba'],
    });

    const errors = await errorsKeepingReclaimMarkers('job-1', ['Stránka p2: nová chyba']);

    expect(errors).toEqual([marker, 'Stránka p2: nová chyba']);
    expect(countReclaims(errors)).toBe(1);
    expect(mocks.prisma.processingJob.findUnique).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      select: { errors: true },
    });
  });

  it('bez jobu nebo značek vrátí jen nové chyby', async () => {
    mocks.prisma.processingJob.findUnique.mockResolvedValue(null);
    expect(await errorsKeepingReclaimMarkers('job-x', ['a'])).toEqual(['a']);
  });
});
