import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Připsání kreditu za platbu přes Účtárnu: podle stavu z GET, skutečně zaplacené
// částky, jednou (idempotence), i po vypršení / zrušení; nesrovnalosti ručně.

// ── Mocks ────────────────────────────────────────────────

const mockUpdate = vi.fn();
const mockUpdateMany = vi.fn();
const mockFindUnique = vi.fn();
const mockFindMany = vi.fn();
vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    paymentRequest: {
      update: (...args: unknown[]) => mockUpdate(...args),
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
  },
}));

const mockCreateTransaction = vi.fn();
vi.mock('@/lib/infrastructure/billing', () => ({
  createTransaction: (...args: unknown[]) => mockCreateTransaction(...args),
  // 1 haléř = 10 kreditů (jen pro test – skutečný kurz je v packages/shared)
  czkToTokens: (halere: number) => halere * 10,
}));

const mockGetPaymentRequest = vi.fn();
vi.mock('@/lib/infrastructure/uctarna', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/infrastructure/uctarna')>();
  return { ...actual, getPaymentRequest: (...args: unknown[]) => mockGetPaymentRequest(...args) };
});

import {
  checkUserPayments,
  effectiveStatus,
  ledgerReferenceId,
  syncPaymentRequest,
  toView,
} from '@/lib/infrastructure/bank-payments';
import { UctarnaError } from '@/lib/infrastructure/uctarna';

// ── Helpers ──────────────────────────────────────────────

const ID = '0b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c11';
const config = { baseUrl: 'https://uctarna.test', apiKey: 'k' };

type Local = Parameters<typeof syncPaymentRequest>[1];

function local(overrides: Partial<Local> = {}): Local {
  return {
    id: 'pr-1',
    userId: 'user-1',
    uctarnaId: ID,
    reference: 'aisedlacek-topup-1',
    amountCzk: 50_000,
    variableSymbol: '1300000001',
    account: '2803462929/2010',
    iban: 'CZ3920100000002803462929',
    spayd: 'SPD*1.0*ACC:CZ39*AM:500.00*CC:CZK*X-VS:1300000001',
    status: 'pending',
    paidAmountCzk: null,
    expiresAt: new Date('2027-01-20T12:00:00Z'),
    paidAt: null,
    creditedAt: null,
    lastCheckedAt: null,
    createdAt: new Date('2027-01-13T12:00:00Z'),
    updatedAt: new Date('2027-01-13T12:00:00Z'),
    ...overrides,
  };
}

function remote(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    reference: 'aisedlacek-topup-1',
    status: 'pending',
    amountHalere: 50_000,
    currency: 'CZK',
    variableSymbol: '1300000001',
    expiresAt: new Date('2027-01-20T12:00:00Z'),
    paidAt: null,
    paidAmountHalere: null,
    payer: null,
    metadata: { userId: 'user-1' },
    payment: { account: 'a', iban: 'b', spayd: 'SPD*1.0' },
    ...overrides,
  };
}

function paid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return remote({
    status: 'paid',
    paidAt: new Date('2027-01-15T08:00:00Z'),
    paidAmountHalere: 50_000,
    payer: { account: null, name: null, transactionId: 'fio:1', bookedOn: '2027-01-15' },
    ...overrides,
  });
}

let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  mockCreateTransaction.mockResolvedValue({ id: 'tx-1' });
  mockUpdate.mockImplementation(async ({ data }: { data: object }) => ({ ...local(), ...data }));
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockFindUnique.mockResolvedValue(local({ status: 'paid', paidAmountCzk: 50_000 }));
  mockFindMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Tests ────────────────────────────────────────────────

describe('syncPaymentRequest', () => {
  it('zaplacený požadavek připíše podle paidAmount pod stabilním referenceId', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid());

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('credited');
    expect(mockGetPaymentRequest).toHaveBeenCalledWith(config, ID);
    expect(mockCreateTransaction).toHaveBeenCalledTimes(1);
    expect(mockCreateTransaction).toHaveBeenCalledWith({
      userId: 'user-1',
      type: 'topup_bank',
      amount: 500_000,
      amountCzk: 50_000,
      description: 'Bankovní převod: 500 Kč',
      referenceId: `uctarna-${ID}`,
    });
    expect(ledgerReferenceId(ID)).toBe(`uctarna-${ID}`);
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { id: 'pr-1', creditedAt: null },
      data: expect.objectContaining({
        status: 'paid',
        paidAmountCzk: 50_000,
        paidAt: new Date('2027-01-15T08:00:00Z'),
      }),
    });
  });

  it('opakované doručení už připsané platby nic nepřipíše', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid());

    const result = await syncPaymentRequest(
      config,
      local({ status: 'paid', paidAmountCzk: 50_000, creditedAt: new Date() }),
    );

    expect(result.outcome).toBe('already_credited');
    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it('souběh: druhý běh projde ledgerem idempotentně a platbu nenahlásí znovu', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid());
    // Záznam mezitím označil první běh (webhook) – updateMany nic nezmění.
    mockUpdateMany.mockResolvedValue({ count: 0 });

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('already_credited');
    // Ledger volání dostal se stejným referenceId – unikátní index druhý zápis odmítne.
    expect(mockCreateTransaction.mock.calls[0]![0].referenceId).toBe(`uctarna-${ID}`);
  });

  it('jiná zaplacená částka (ruční spárování): připíše se zaplacená, ne požadovaná', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid({ paidAmountHalere: 45_050 }));

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('credited');
    expect(mockCreateTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 450_500,
        amountCzk: 45_050,
        description: 'Bankovní převod: 450.50 Kč',
      }),
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ruční spárování'));
  });

  it.each(['expired', 'cancelled'])(
    'platba došlá na požadavek ve stavu %s se připíše',
    async (status) => {
      mockGetPaymentRequest.mockResolvedValue(paid());

      const result = await syncPaymentRequest(config, local({ status }));

      expect(result.outcome).toBe('credited');
      expect(mockCreateTransaction).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['pending', 'expired', 'cancelled'])(
    'nezaplacený stav %s jen zapíše lokálně, nic nepřipíše',
    async (status) => {
      mockGetPaymentRequest.mockResolvedValue(remote({ status }));

      mockFindUnique.mockResolvedValue(local({ status }));

      const result = await syncPaymentRequest(config, local());

      expect(result.outcome).toBe('unpaid');
      expect(result.request.status).toBe(status);
      expect(mockCreateTransaction).not.toHaveBeenCalled();
      // Jen dosud nepřipsaný záznam – připsanou platbu zápis stavu nepřepíše.
      expect(mockUpdateMany).toHaveBeenCalledWith({
        where: { id: 'pr-1', creditedAt: null, status: { not: 'paid' } },
        data: { status, lastCheckedAt: expect.any(Date) },
      });
      expect(mockUpdate).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['jiný uživatel v metadatech', { metadata: { userId: 'user-2' } }],
    ['jiná reference', { reference: 'aisedlacek-topup-2' }],
    ['jiná měna', { currency: 'EUR' }],
  ])('nepřipíše, když požadavek nesedí s lokálním záznamem: %s', async (_name, overrides) => {
    mockGetPaymentRequest.mockResolvedValue(paid(overrides));

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('manual');
    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('zaplaceno bez zaplacené částky → ručně, nic nepřipíše', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid({ paidAmountHalere: null, payer: null }));

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('manual');
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('částka nad rozsah ledgeru → ručně', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid({ paidAmountHalere: 300_000_000 }));

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('manual');
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('souběh: běh se starým stavem „pending“ nepřepíše platbu připsanou mezitím', async () => {
    // Tento běh četl Účtárnu před spárováním; webhook mezitím platbu připsal.
    mockGetPaymentRequest.mockResolvedValue(remote({ status: 'pending' }));
    mockUpdateMany.mockResolvedValue({ count: 0 });
    const creditedRow = local({ status: 'paid', paidAmountCzk: 50_000, creditedAt: new Date() });
    mockFindUnique.mockResolvedValue(creditedRow);

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('already_credited');
    expect(result.request.status).toBe('paid');
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('připsaný záznam se stavem jiným než paid se dorovná na paid, nic se nepřipíše', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid());

    const result = await syncPaymentRequest(
      config,
      local({ status: 'pending', paidAmountCzk: 50_000, creditedAt: new Date() }),
    );

    expect(result.outcome).toBe('already_credited');
    expect(result.request.status).toBe('paid');
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 'pr-1' },
      data: { status: 'paid', lastCheckedAt: expect.any(Date) },
    });
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('lokálně zaplacený, v Účtárně ne: kredit se neodebírá, stav se nepřepíše', async () => {
    mockGetPaymentRequest.mockResolvedValue(remote({ status: 'cancelled' }));

    const result = await syncPaymentRequest(
      config,
      local({ status: 'paid', paidAmountCzk: 50_000, creditedAt: new Date() }),
    );

    expect(result.outcome).toBe('already_credited');
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('chybu Účtárny i chybu zápisu do ledgeru propustí volajícímu', async () => {
    mockGetPaymentRequest.mockRejectedValueOnce(new UctarnaError('unavailable', 'x'));
    await expect(syncPaymentRequest(config, local())).rejects.toBeInstanceOf(UctarnaError);

    mockGetPaymentRequest.mockResolvedValue(paid());
    mockCreateTransaction.mockRejectedValue(new Error('db down'));
    await expect(syncPaymentRequest(config, local())).rejects.toThrow('db down');
    // Záznam se neoznačil jako připsaný – další pokus připíše.
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });
});

describe('checkUserPayments', () => {
  it('ověří čekající i nedávno uzavřené požadavky a spočítá připsané', async () => {
    const second = '1b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c22';
    mockFindMany
      .mockResolvedValueOnce([local()])
      .mockResolvedValueOnce([local({ id: 'pr-2', uctarnaId: second, status: 'expired' })]);
    mockGetPaymentRequest
      .mockResolvedValueOnce(remote())
      .mockResolvedValueOnce(paid({ id: second }));

    const summary = await checkUserPayments(config, 'user-1');

    expect(summary).toEqual({ credited: 1, failed: 0 });
    expect(mockFindMany.mock.calls[0]![0].where).toEqual({ userId: 'user-1', status: 'pending' });
    expect(mockFindMany.mock.calls[1]![0].where).toMatchObject({
      userId: 'user-1',
      status: { in: ['expired', 'cancelled'] },
    });
  });

  it('při výpadku Účtárny skončí po prvním dotazu', async () => {
    mockFindMany.mockResolvedValueOnce([local(), local({ id: 'pr-2' })]).mockResolvedValueOnce([]);
    mockGetPaymentRequest.mockRejectedValue(new UctarnaError('unavailable', 'timeout'));

    const summary = await checkUserPayments(config, 'user-1');

    expect(summary).toEqual({ credited: 0, failed: 1 });
    expect(mockGetPaymentRequest).toHaveBeenCalledTimes(1);
  });
});

describe('zobrazení', () => {
  it('čekající požadavek po lhůtě se ukazuje jako prošlý a bez QR', () => {
    const now = new Date('2027-01-21T00:00:00Z');
    expect(effectiveStatus(local(), now)).toBe('expired');
    expect(toView(local(), now)).toMatchObject({ status: 'expired', spayd: null });
  });

  it('čekající požadavek nese údaje k platbě, ale ne id z Účtárny ani uživatele', () => {
    const view = toView(local(), new Date('2027-01-14T00:00:00Z'));
    expect(view).toMatchObject({
      id: 'pr-1',
      status: 'pending',
      amountCzk: 50_000,
      variableSymbol: '1300000001',
      spayd: expect.stringContaining('SPD*1.0'),
    });
    expect(view).not.toHaveProperty('uctarnaId');
    expect(view).not.toHaveProperty('userId');
    expect(view).not.toHaveProperty('reference');
  });
});
