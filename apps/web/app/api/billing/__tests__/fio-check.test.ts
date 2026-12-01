import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FioStatementResult, FioTransaction } from '@/lib/infrastructure/fio-statement';
import { resetRateLimit } from '@/lib/infrastructure/rate-limit';
import { resetFioReportsForTests } from '@/lib/infrastructure/fio-payments';

// Ověření bankovního převodu: připisuje jen nové příchozí platby v CZK s VS
// uživatele z doby od jeho registrace, storno odečte, „připsáno“ nepočítá dříve
// připsané platby a chyby/limit Fio vrací jako kódy, které UI přeloží.

const mockGetAuthenticatedUserId = vi.fn();
const mockUserFindUnique = vi.fn();
const mockTxFindMany = vi.fn();
const mockCreateTransaction = vi.fn();
const mockGetTokenBalance = vi.fn();
const mockEnsureVariableSymbol = vi.fn();
const mockGetFioTransactions = vi.fn<(token: string) => Promise<FioStatementResult>>();

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    user: { findUnique: (...args: unknown[]) => mockUserFindUnique(...args) },
    tokenTransaction: { findMany: (...args: unknown[]) => mockTxFindMany(...args) },
  },
}));

vi.mock('@/lib/infrastructure/billing', () => ({
  createTransaction: (...args: unknown[]) => mockCreateTransaction(...args),
  // 20 000 kreditů za 1 Kč jako v ceníku (200 za haléř)
  czkToTokens: (halire: number) => halire * 200,
  getTokenBalance: (...args: unknown[]) => mockGetTokenBalance(...args),
  ensureVariableSymbol: (...args: unknown[]) => mockEnsureVariableSymbol(...args),
}));

vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: () => mockGetAuthenticatedUserId(),
}));

vi.mock('@/lib/infrastructure/fio-statement', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/infrastructure/fio-statement')>();
  return {
    FIO_MIN_INTERVAL_MS: 32_000,
    pragueDate: actual.pragueDate,
    getFioTransactions: (token: string) => mockGetFioTransactions(token),
  };
});

import { POST } from '@/app/api/billing/fio-check/route';

function tx(
  id: string,
  amount: number,
  vs: string | null,
  extra: Partial<FioTransaction> = {},
): FioTransaction {
  return {
    id,
    amount,
    currency: 'CZK',
    variableSymbol: vs,
    date: '2026-11-20',
    orderId: null,
    ...extra,
  };
}

function statement(transactions: FioTransaction[]): void {
  mockGetFioTransactions.mockResolvedValue({ ok: true, transactions });
}

/** Úspěšná odpověď: počet nově připsaných plateb, zůstatek a odpočet dalšího ověření. */
function ok(credited: number): unknown {
  return { credited, balance: 5000, nextCheckInSeconds: 32 };
}

async function check(): Promise<{ status: number; body: unknown }> {
  resetRateLimit('fio-check:user-1');
  const res = await POST();
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimit('fio-check:user-1');
  resetFioReportsForTests();
  vi.stubEnv('FIO_API_TOKEN', 'fio-token');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mockGetAuthenticatedUserId.mockResolvedValue({ userId: 'user-1' });
  // Registrace 1. 11. 2026 v 0:30 pražského času (v UTC ještě 31. 10.)
  mockUserFindUnique.mockResolvedValue({
    variableSymbol: 123456,
    createdAt: new Date(Date.UTC(2026, 9, 31, 23, 30)),
  });
  mockTxFindMany.mockResolvedValue([]);
  mockCreateTransaction.mockResolvedValue({});
  mockGetTokenBalance.mockResolvedValue(5000);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('POST /api/billing/fio-check', () => {
  it('připíše jen příchozí CZK platby s VS uživatele', async () => {
    statement([
      tx('1', 200, '123456'),
      tx('2', 300.5, '0123456'), // úvodní nuly – stejný symbol
      tx('3', 100, '654321'), // cizí VS
      tx('4', -50, '123456'), // odchozí
      tx('5', 100, null), // bez VS
      tx('6', 100, '123456abc'), // nečíselný VS
      tx('7', 40, '123456', { currency: 'EUR' }), // jiná měna
    ]);

    const { status, body } = await check();

    expect(status).toBe(200);
    expect(body).toEqual(ok(2));
    expect(mockGetFioTransactions).toHaveBeenCalledWith('fio-token');
    expect(mockCreateTransaction.mock.calls.map((c) => c[0])).toEqual([
      {
        userId: 'user-1',
        type: 'topup_bank',
        amount: 4_000_000,
        amountCzk: 20_000,
        description: 'Bankovní převod: 200 Kč',
        referenceId: 'fio-1',
      },
      expect.objectContaining({
        referenceId: 'fio-2',
        amountCzk: 30_050,
        description: 'Bankovní převod: 300.50 Kč',
      }),
    ]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('EUR'));
  });

  it('platbu s ID pokynu připíše pod klíčem pokynu', async () => {
    statement([tx('20', 500, '123456', { orderId: 'P' })]);

    expect((await check()).body).toEqual(ok(1));
    expect(mockCreateTransaction.mock.calls[0]![0]).toMatchObject({
      referenceId: 'fio-pokyn-P',
      amountCzk: 50_000,
    });
  });

  it('dříve připsané platby znovu nezakládá ani nezapočítá do „připsáno“', async () => {
    statement([tx('1', 200, '123456'), tx('2', 300, '123456')]);
    mockTxFindMany.mockResolvedValue([{ referenceId: 'fio-1', amountCzk: 20_000 }]);

    expect((await check()).body).toEqual(ok(1));
    expect(mockTxFindMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', referenceId: { in: ['fio-1', 'fio-2'] } },
      select: { referenceId: true, amountCzk: true },
    });
    expect(mockCreateTransaction).toHaveBeenCalledTimes(1);
    expect(mockCreateTransaction.mock.calls[0]![0]).toMatchObject({ referenceId: 'fio-2' });
  });

  it('platbu připsanou pod ID jiného pohybu téhož pokynu nepřipíše podruhé', async () => {
    statement([
      tx('21', 500, '123456', { orderId: 'P' }),
      tx('20', 500, '123456', { orderId: 'P' }),
      tx('22', -500, null, { orderId: 'P' }),
    ]);
    mockTxFindMany.mockResolvedValue([{ referenceId: 'fio-21', amountCzk: 50_000 }]);

    expect((await check()).body).toEqual(ok(0));
    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('po vypadnutí starších pohybů pokynu z okna platbu znovu nepřipíše', async () => {
    // Den 1: +500, storno, znovu +500 – připsáno jednou pod klíčem pokynu.
    statement([tx('22', 500, '123456', { orderId: 'P' })]);
    mockTxFindMany.mockResolvedValue([{ referenceId: 'fio-pokyn-P', amountCzk: 50_000 }]);

    expect((await check()).body).toEqual(ok(0));
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('stornovanou platbu nepřipíše', async () => {
    statement([
      tx('10', 1000, '123456', { orderId: 'P' }),
      tx('11', -1000, null, { orderId: 'P' }),
    ]);

    expect((await check()).body).toEqual(ok(0));
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('storno už připsané platby kredit neodebere, nahlásí ho jednou k ručnímu řešení', async () => {
    statement([
      tx('10', 1000, '123456', { orderId: 'P' }),
      tx('11', -1000, null, { orderId: 'P' }),
    ]);
    mockTxFindMany.mockResolvedValue([{ referenceId: 'fio-10', amountCzk: 100_000 }]);

    expect((await check()).body).toEqual(ok(0));
    await check();

    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('vyřešit ručně'));
  });

  it('duplicitní zaúčtování připíše jen jednou a upozorní, že čeká na storno', async () => {
    statement([
      tx('20', 500, '123456', { orderId: 'P' }),
      tx('21', 500, '123456', { orderId: 'P' }),
    ]);

    expect((await check()).body).toEqual(ok(1));
    expect(mockCreateTransaction.mock.calls[0]![0]).toMatchObject({
      referenceId: 'fio-pokyn-P',
      amountCzk: 50_000,
      description: 'Bankovní převod: 500 Kč',
    });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('duplicitní zaúčtování'));
  });

  it('duplicita ani její storno u už připsané platby nic nepřipíše ani nehlásí', async () => {
    mockTxFindMany.mockResolvedValue([{ referenceId: 'fio-pokyn-P', amountCzk: 50_000 }]);

    statement([
      tx('20', 500, '123456', { orderId: 'P' }),
      tx('21', 500, '123456', { orderId: 'P' }),
    ]);
    expect((await check()).body).toEqual(ok(0));

    statement([
      tx('20', 500, '123456', { orderId: 'P' }),
      tx('21', 500, '123456', { orderId: 'P' }),
      tx('22', -500, null, { orderId: 'P' }),
    ]);
    expect((await check()).body).toEqual(ok(0));

    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('příchozí platba s poplatkem v témže pokynu připíše čistou částku', async () => {
    statement([tx('30', 1000, '123456', { orderId: 'F' }), tx('31', -30, null, { orderId: 'F' })]);

    expect((await check()).body).toEqual(ok(1));
    expect(mockCreateTransaction.mock.calls[0]![0]).toMatchObject({ amountCzk: 97_000 });
  });

  it('pokyn s pohyby s cizím VS nepřipíše a nahlásí', async () => {
    statement([
      tx('1', 1000, '123456', { orderId: 'M' }),
      tx('2', 5000, '654321', { orderId: 'M' }),
    ]);

    expect((await check()).body).toEqual(ok(0));
    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('různými VS'));
  });

  it('platbu z doby před registrací uživatele nepřipíše (VS mu tehdy nepatřil)', async () => {
    statement([
      tx('1', 500, '123456', { date: '2026-10-31' }),
      tx('2', 500, '123456', { date: '2026-11-01' }), // den registrace (pražský)
      tx('3', 500, '123456', { date: null }),
    ]);

    expect((await check()).body).toEqual(ok(1));
    expect(mockCreateTransaction.mock.calls[0]![0]).toMatchObject({ referenceId: 'fio-2' });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('starší než účet'));
  });

  it('kredit nad rozsah ledgeru (Int) přeskočí a ostatní platby připíše', async () => {
    statement([tx('1', 150_000, '123456'), tx('2', 100, '123456')]);

    expect((await check()).body).toEqual(ok(1));
    expect(mockCreateTransaction.mock.calls[0]![0]).toMatchObject({ referenceId: 'fio-2' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('připsat ručně'));
  });

  it('chyba zápisu jedné platby nezablokuje ostatní a vrátí credit_failed', async () => {
    statement([tx('1', 100, '123456'), tx('2', 200, '123456')]);
    mockCreateTransaction.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce({});

    const { status, body } = await check();

    expect(status).toBe(500);
    expect(body).toEqual({ error: 'credit_failed', credited: 1, balance: 5000 });
    expect(mockCreateTransaction).toHaveBeenCalledTimes(2);
  });

  it('bez plateb se na ledger neptá', async () => {
    statement([]);

    expect((await check()).body).toEqual(ok(0));
    expect(mockTxFindMany).not.toHaveBeenCalled();
  });

  it('limit Fio předá jako 429 a uživatelův pokus nezapočte', async () => {
    mockGetFioTransactions.mockResolvedValueOnce({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 12,
    });

    const res = await POST();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'rate_limited', retryAfterSeconds: 12 });

    // Po odpočtu Fio už uživatele nezastaví jeho vlastní limit.
    statement([]);
    expect((await POST()).status).toBe(200);
  });

  it('nedostupná banka → 502 s kódem chyby', async () => {
    mockGetFioTransactions.mockResolvedValue({ ok: false, reason: 'unavailable' });

    const { status, body } = await check();

    expect(status).toBe(502);
    expect(body).toEqual({ error: 'bank_unavailable' });
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('jeden uživatel nejvýš jedno ověření za interval', async () => {
    statement([]);

    expect((await POST()).status).toBe(200);
    const second = await POST();

    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ error: 'rate_limited' });
    expect(mockGetFioTransactions).toHaveBeenCalledTimes(1);
  });

  it('bez FIO_API_TOKEN vrátí 503 a banky se neptá', async () => {
    vi.stubEnv('FIO_API_TOKEN', '');

    const { status, body } = await check();

    expect(status).toBe(503);
    expect(body).toEqual({ error: 'not_configured' });
    expect(mockGetFioTransactions).not.toHaveBeenCalled();
  });

  it('uživateli bez VS ho nejdřív přidělí', async () => {
    mockUserFindUnique.mockResolvedValue({
      variableSymbol: null,
      createdAt: new Date(Date.UTC(2026, 0, 1)),
    });
    mockEnsureVariableSymbol.mockResolvedValue(777777);
    statement([tx('9', 100, '777777')]);

    expect((await check()).body).toEqual(ok(1));
    expect(mockEnsureVariableSymbol).toHaveBeenCalledWith('user-1');
  });
});
