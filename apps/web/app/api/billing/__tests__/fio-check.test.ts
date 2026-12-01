import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FioStatementResult, FioTransaction } from '@/lib/infrastructure/fio-statement';
import { resetRateLimit } from '@/lib/infrastructure/rate-limit';

// Ověření bankovního převodu: připisuje jen nové příchozí platby v CZK
// s VS uživatele, „připsáno“ nepočítá dříve připsané platby a chyby/limit Fio
// vrací jako kódy, které UI přeloží.

const mockUserFindUnique = vi.fn();
const mockUserUpdate = vi.fn();
const mockTxFindMany = vi.fn();
const mockCreateTransaction = vi.fn();
const mockGetTokenBalance = vi.fn();
const mockGenerateVariableSymbol = vi.fn();
const mockGetFioTransactions = vi.fn<(token: string) => Promise<FioStatementResult>>();

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
      update: (...args: unknown[]) => mockUserUpdate(...args),
    },
    tokenTransaction: { findMany: (...args: unknown[]) => mockTxFindMany(...args) },
  },
}));

vi.mock('@/lib/infrastructure/billing', () => ({
  createTransaction: (...args: unknown[]) => mockCreateTransaction(...args),
  czkToTokens: (halire: number) => halire * 10,
  getTokenBalance: (...args: unknown[]) => mockGetTokenBalance(...args),
  generateVariableSymbol: (...args: unknown[]) => mockGenerateVariableSymbol(...args),
}));

const mockGetAuthenticatedUserId = vi.fn();
vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: () => mockGetAuthenticatedUserId(),
}));

vi.mock('@/lib/infrastructure/fio-statement', () => ({
  FIO_MIN_INTERVAL_MS: 30_000,
  getFioTransactions: (token: string) => mockGetFioTransactions(token),
}));

import { POST } from '@/app/api/billing/fio-check/route';

function tx(
  id: string,
  amount: number,
  vs: string | null,
  currency: string | null = 'CZK',
): FioTransaction {
  return { id, amount, currency, variableSymbol: vs };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimit('fio-check:user-1');
  vi.stubEnv('FIO_API_TOKEN', 'fio-token');
  mockGetAuthenticatedUserId.mockResolvedValue({ userId: 'user-1' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mockUserFindUnique.mockResolvedValue({ variableSymbol: 123456 });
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
    mockGetFioTransactions.mockResolvedValue({
      ok: true,
      transactions: [
        tx('1', 200, '123456'),
        tx('2', 300, '0123456'), // úvodní nuly – stejný symbol
        tx('3', 100, '654321'), // cizí VS
        tx('4', -50, '123456'), // odchozí / storno
        tx('5', 100, null), // bez VS
        tx('6', 100, '123456abc'), // nečíselný VS
        tx('7', 40, '123456', 'EUR'), // jiná měna
      ],
    });

    const res = await POST();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ credited: 2, balance: 5000 });
    expect(mockGetFioTransactions).toHaveBeenCalledWith('fio-token');
    expect(mockCreateTransaction.mock.calls.map((c) => c[0])).toEqual([
      {
        userId: 'user-1',
        type: 'topup_bank',
        amount: 200_000,
        amountCzk: 20_000,
        description: 'Bankovní převod: 200 Kč',
        referenceId: 'fio-1',
      },
      expect.objectContaining({ referenceId: 'fio-2', amountCzk: 30_000 }),
    ]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('EUR'));
  });

  it('dříve připsané platby znovu nezakládá ani nezapočítá do „připsáno“', async () => {
    mockGetFioTransactions.mockResolvedValue({
      ok: true,
      transactions: [tx('1', 200, '123456'), tx('2', 300, '123456')],
    });
    mockTxFindMany.mockResolvedValue([{ referenceId: 'fio-1' }]);

    const res = await POST();

    expect(await res.json()).toEqual({ credited: 1, balance: 5000 });
    expect(mockTxFindMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', referenceId: { in: ['fio-1', 'fio-2'] } },
      select: { referenceId: true },
    });
    expect(mockCreateTransaction).toHaveBeenCalledTimes(1);
    expect(mockCreateTransaction.mock.calls[0]![0]).toMatchObject({ referenceId: 'fio-2' });
  });

  it('bez plateb se na ledger neptá', async () => {
    mockGetFioTransactions.mockResolvedValue({ ok: true, transactions: [] });

    expect(await (await POST()).json()).toEqual({ credited: 0, balance: 5000 });
    expect(mockTxFindMany).not.toHaveBeenCalled();
  });

  it('limit Fio předá jako 429 s dobou čekání', async () => {
    mockGetFioTransactions.mockResolvedValue({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 12,
    });

    const res = await POST();

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'rate_limited', retryAfterSeconds: 12 });
  });

  it('nedostupná banka → 502 s kódem chyby', async () => {
    mockGetFioTransactions.mockResolvedValue({ ok: false, reason: 'unavailable' });

    const res = await POST();

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'bank_unavailable' });
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('jeden uživatel nejvýš jedno ověření za 30 s', async () => {
    mockGetFioTransactions.mockResolvedValue({ ok: true, transactions: [] });

    expect((await POST()).status).toBe(200);
    const second = await POST();

    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ error: 'rate_limited' });
    expect(mockGetFioTransactions).toHaveBeenCalledTimes(1);
  });

  it('bez FIO_API_TOKEN vrátí 503 a banky se neptá', async () => {
    vi.stubEnv('FIO_API_TOKEN', '');

    const res = await POST();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'not_configured' });
    expect(mockGetFioTransactions).not.toHaveBeenCalled();
  });

  it('uživateli bez VS ho nejdřív vygeneruje', async () => {
    mockUserFindUnique.mockResolvedValue({ variableSymbol: null });
    mockGenerateVariableSymbol.mockResolvedValue(777777);
    mockGetFioTransactions.mockResolvedValue({
      ok: true,
      transactions: [tx('9', 100, '777777')],
    });

    expect(await (await POST()).json()).toEqual({ credited: 1, balance: 5000 });
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { variableSymbol: 777777 },
    });
  });
});
