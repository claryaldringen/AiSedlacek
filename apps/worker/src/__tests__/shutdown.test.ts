import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Audit 2026-12: řízené ukončení workeru – zaplacená OCR dávka se nesmí zahodit
// SIGKILLem a restart se nesmí počítat do MAX_RECLAIMS.

const mocks = vi.hoisted(() => ({
  prisma: { processingJob: { updateMany: vi.fn(), findUnique: vi.fn() } },
}));

vi.mock('@ai-sedlacek/db', () => ({ prisma: mocks.prisma }));

import {
  isShuttingDown,
  requestShutdown,
  requeueForShutdown,
  resetShutdownForTests,
  waitForIdle,
  SHUTDOWN_REQUEUED_STEP,
} from '../lib/shutdown';
import { finishRunningJob, jobInterruption } from '../lib/job-status';
import { RECLAIM_MARKER } from '../lib/reclaim';

beforeEach(() => {
  vi.clearAllMocks();
  resetShutdownForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('příznak ukončení', () => {
  it('je vypnutý, dokud nepřijde signál', () => {
    expect(isShuttingDown()).toBe(false);
    requestShutdown();
    expect(isShuttingDown()).toBe(true);
  });
});

describe('requeueForShutdown', () => {
  it('vrátí běžící job do fronty bez značky reclaimu', async () => {
    mocks.prisma.processingJob.updateMany.mockResolvedValue({ count: 1 });

    await expect(requeueForShutdown('job-1')).resolves.toBe(true);

    const call = mocks.prisma.processingJob.updateMany.mock.calls[0]![0];
    expect(call).toEqual({
      where: { id: 'job-1', status: 'running' },
      data: { status: 'queued', currentStep: SHUTDOWN_REQUEUED_STEP },
    });
    // Restart není pád jobu – do MAX_RECLAIMS se nepočítá
    expect(JSON.stringify(call)).not.toContain(RECLAIM_MARKER);
    expect(call.data.errors).toBeUndefined();
  });

  it('zrušený job nechá být', async () => {
    mocks.prisma.processingJob.updateMany.mockResolvedValue({ count: 0 });
    await expect(requeueForShutdown('job-1')).resolves.toBe(false);
  });
});

describe('waitForIdle', () => {
  it('počká, až doběhnou běžící joby', async () => {
    vi.useFakeTimers();
    let active = 2;
    const done = waitForIdle(() => active, 10_000, 100);
    await vi.advanceTimersByTimeAsync(300);
    active = 0;
    await vi.advanceTimersByTimeAsync(100);
    await expect(done).resolves.toBe(true);
  });

  it('po vypršení limitu vrátí false', async () => {
    vi.useFakeTimers();
    const done = waitForIdle(() => 1, 1_000, 100);
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(done).resolves.toBe(false);
  });

  it('bez běžících jobů skončí hned', async () => {
    await expect(waitForIdle(() => 0, 1_000)).resolves.toBe(true);
  });
});

describe('finishRunningJob', () => {
  it('zapisuje závěrečný stav jen běžícímu jobu', async () => {
    mocks.prisma.processingJob.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      finishRunningJob('job-1', { status: 'completed', currentStep: 'Hotovo', completedPages: 1 }),
    ).resolves.toBe(true);

    expect(mocks.prisma.processingJob.updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'running' },
      data: { status: 'completed', currentStep: 'Hotovo', completedPages: 1 },
    });
  });

  it('zrušený job nepřepíše', async () => {
    mocks.prisma.processingJob.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      finishRunningJob('job-1', { status: 'completed', currentStep: 'Hotovo' }),
    ).resolves.toBe(false);
  });
});

describe('jobInterruption', () => {
  it('zrušení má přednost před ukončením workeru', async () => {
    mocks.prisma.processingJob.findUnique.mockResolvedValue({ status: 'cancelled' });
    requestShutdown();
    await expect(jobInterruption('job-1')).resolves.toBe('cancelled');
  });

  it('běžící job: null, při ukončování workeru shutdown', async () => {
    mocks.prisma.processingJob.findUnique.mockResolvedValue({ status: 'running' });
    await expect(jobInterruption('job-1')).resolves.toBeNull();
    requestShutdown();
    await expect(jobInterruption('job-1')).resolves.toBe('shutdown');
  });
});
