import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hook bez Reactu: useRef/useCallback/useEffect jako prosté funkce – testuje se
// jen logika pollu (kdy se volá onErrorCode a jak se Promise vyřeší).
vi.mock('react', () => ({
  useRef: <T>(value: T) => ({ current: value }),
  useCallback: <T>(fn: T) => fn,
  useEffect: () => undefined,
}));

const mockApiFetch = vi.fn();
vi.mock('@/lib/infrastructure/api-client', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

// Alias bez prefixu „use“ – volá se mimo komponentu (React je výše mockovaný)
import { useJobPolling as createJobPolling } from '../useJobPolling';

function statusResponse(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

beforeEach(() => {
  vi.useFakeTimers();
  mockApiFetch.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

async function poll(body: Record<string, unknown>): Promise<{
  outcome: string;
  codes: (string | null)[];
}> {
  mockApiFetch.mockImplementation(async () => statusResponse(body));
  const { pollJob } = createJobPolling();
  const codes: (string | null)[] = [];
  const promise = pollJob('job-1', { onErrorCode: (code) => codes.push(code) });
  await vi.advanceTimersByTimeAsync(2000);
  return { outcome: await promise, codes };
}

describe('useJobPolling – kód chyby ukončeného jobu', () => {
  it('chyba jobu předá kód (credit_busy)', async () => {
    const result = await poll({ status: 'error', errorCode: 'credit_busy' });
    expect(result).toEqual({ outcome: 'error', codes: ['credit_busy'] });
  });

  it('doběhlý job, který část stránek přeskočil kvůli kreditu, předá kód také', async () => {
    const result = await poll({ status: 'completed', errorCode: 'insufficient_credit' });
    expect(result).toEqual({ outcome: 'completed', codes: ['insufficient_credit'] });
  });

  it('doběhlý job bez kódu předá null, zrušený job kód nepředá', async () => {
    expect(await poll({ status: 'completed', errorCode: null })).toEqual({
      outcome: 'completed',
      codes: [null],
    });
    expect(await poll({ status: 'cancelled' })).toEqual({ outcome: 'cancelled', codes: [] });
  });
});

// Oprava kontextů počítá přeskočené dokumenty z `errors` ukončeného jobu.
describe('useJobPolling – errors ukončeného jobu (onErrors)', () => {
  async function pollErrors(
    body: Record<string, unknown>,
  ): Promise<{ outcome: string; errors: string[][] }> {
    mockApiFetch.mockImplementation(async () => statusResponse(body));
    const { pollJob } = createJobPolling();
    const errors: string[][] = [];
    const promise = pollJob('job-1', { onErrors: (e) => errors.push(e) });
    await vi.advanceTimersByTimeAsync(2000);
    return { outcome: await promise, errors };
  }

  it('předá errors u jobu ukončeného chybou i doběhlého jobu', async () => {
    const errors = ['Dokument doc-1: přeskočen …', 'Nedostatečný kredit …'];
    expect(await pollErrors({ status: 'error', errorCode: 'credit_busy', errors })).toEqual({
      outcome: 'error',
      errors: [errors],
    });
    expect(await pollErrors({ status: 'completed', errors: ['Stránka p1: …'] })).toEqual({
      outcome: 'completed',
      errors: [['Stránka p1: …']],
    });
  });

  it('chybějící nebo nečitelné errors → prázdné pole', async () => {
    for (const errors of [undefined, null, 'text', { 0: 'x' }]) {
      expect(await pollErrors({ status: 'error', errors })).toEqual({
        outcome: 'error',
        errors: [[]],
      });
    }
    expect(await pollErrors({ status: 'completed' })).toEqual({
      outcome: 'completed',
      errors: [[]],
    });
  });

  it('zrušený ani ještě běžící job errors nepředá', async () => {
    expect(await pollErrors({ status: 'cancelled', errors: ['x'] })).toEqual({
      outcome: 'cancelled',
      errors: [],
    });

    mockApiFetch.mockImplementation(async () =>
      statusResponse({ status: 'running', errors: ['x'] }),
    );
    const { pollJob, stopPolling } = createJobPolling();
    const received: string[][] = [];
    void pollJob('job-1', { onErrors: (e) => received.push(e) });
    await vi.advanceTimersByTimeAsync(4000);
    stopPolling();
    expect(received).toEqual([]);
  });
});

// Placený job běží na serveru dál – jediná chyba dotazu na stav ho nesmí
// v UI prohlásit za selhaný.
describe('useJobPolling – přechodné chyby dotazu na stav', () => {
  it('výpadek sítě a 5xx sledování nepřeruší, job doběhne jako completed', async () => {
    mockApiFetch
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(
        statusResponse({ status: 'running', completedPages: 1, totalPages: 2 }),
      )
      .mockResolvedValueOnce(statusResponse({ status: 'completed', errorCode: null }));
    const { pollJob } = createJobPolling();
    const codes: (string | null)[] = [];
    const progress: [number, number][] = [];
    const promise = pollJob('job-1', {
      onErrorCode: (code) => codes.push(code),
      onProgress: (completed, total) => progress.push([completed, total]),
    });
    await vi.advanceTimersByTimeAsync(8000);
    expect(await promise).toBe('completed');
    expect(mockApiFetch).toHaveBeenCalledTimes(4);
    expect(codes).toEqual([null]);
    expect(progress).toEqual([[1, 2]]);
  });

  it('nečitelný job (404) skončí chybou hned, bez kódu a errors', async () => {
    mockApiFetch.mockImplementation(async () => new Response('{}', { status: 404 }));
    const { pollJob } = createJobPolling();
    const onErrorCode = vi.fn();
    const onErrors = vi.fn();
    const promise = pollJob('job-1', { onErrorCode, onErrors });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await promise).toBe('error');
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(onErrorCode).not.toHaveBeenCalled();
    expect(onErrors).not.toHaveBeenCalled();
  });

  it('trvalý výpadek to po omezeném počtu pokusů vzdá jako error', async () => {
    mockApiFetch.mockImplementation(async () => {
      throw new TypeError('Failed to fetch');
    });
    const { pollJob } = createJobPolling();
    const onErrorCode = vi.fn();
    const promise = pollJob('job-1', { onErrorCode });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await promise).toBe('error');
    expect(mockApiFetch).toHaveBeenCalledTimes(31);
    expect(onErrorCode).not.toHaveBeenCalled();
  });

  it('stopPolling ukončí čekání jako cancelled – await nezůstane viset', async () => {
    mockApiFetch.mockImplementation(async () => statusResponse({ status: 'running' }));
    const { pollJob, stopPolling } = createJobPolling();
    const promise = pollJob('job-1');
    await vi.advanceTimersByTimeAsync(2000);
    stopPolling();
    expect(await promise).toBe('cancelled');
  });
});
