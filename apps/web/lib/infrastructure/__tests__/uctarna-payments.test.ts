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
  buildReturnUrl,
  checkUserPayments,
  effectiveStatus,
  ledgerReferenceId,
  syncPaymentRequest,
  toView,
} from '@/lib/infrastructure/uctarna-payments';
import { UctarnaError } from '@/lib/infrastructure/uctarna';

// ── Helpers ──────────────────────────────────────────────

const ID = '0b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c11';
const CARD_URL = `https://uctarna.test/platba/${ID}/karta`;
/** Zápis stavu „řeší se ručně“ – jen dosud nepřipsanému záznamu. */
const MARK_MANUAL = {
  where: { id: 'pr-1', creditedAt: null },
  data: { status: 'manual', lastCheckedAt: expect.any(Date) },
};
const config = {
  baseUrl: 'https://uctarna.test',
  apiKey: 'k',
  publicOrigin: 'https://uctarna.test',
};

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
    cardUrl: null,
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
    refundedAmountHalere: 0,
    payer: null,
    metadata: { userId: 'user-1' },
    payment: { account: 'a', iban: 'b', spayd: 'SPD*1.0', cardUrl: null },
    ...overrides,
  };
}

function paid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return remote({
    status: 'paid',
    paidAt: new Date('2027-01-15T08:00:00Z'),
    paidAmountHalere: 50_000,
    payer: {
      method: 'bank',
      test: false,
      account: null,
      name: null,
      transactionId: 'fio:1',
      bookedOn: '2027-01-15',
    },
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
      // „pending“ z Účtárny potvrdí jen lokální „pending“ – právě zrušený požadavek
      // se opožděným zápisem mezi čekající nevrátí.
      expect(mockUpdateMany).toHaveBeenCalledWith({
        where: {
          id: 'pr-1',
          creditedAt: null,
          status: status === 'pending' ? 'pending' : { not: 'paid' },
        },
        data: { status, cardUrl: null, lastCheckedAt: expect.any(Date) },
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
    expect(errorSpy).toHaveBeenCalled();
    // Přestane být „čekající“: žádný QR, žádné ověřování každých 20 s.
    expect(mockUpdateMany).toHaveBeenCalledWith(MARK_MANUAL);
  });

  it('testovací platba kartou se nepřipíše', async () => {
    mockGetPaymentRequest.mockResolvedValue(
      paid({
        payer: {
          method: 'card',
          test: true,
          account: null,
          name: null,
          transactionId: 'stripe:pi_test',
          bookedOn: '2027-01-15',
        },
      }),
    );

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('manual');
    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledWith(MARK_MANUAL);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('testovací platbou'));
  });

  it('ostrá platba kartou se připíše jako dobití kartou (v historii „Karta“)', async () => {
    mockGetPaymentRequest.mockResolvedValue(
      paid({
        payer: {
          method: 'card',
          test: false,
          account: null,
          name: null,
          transactionId: 'stripe:pi_live',
          bookedOn: '2027-01-15',
        },
      }),
    );

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('credited');
    expect(mockCreateTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'topup_stripe',
        amount: 500_000,
        amountCzk: 50_000,
        description: 'Dobití kartou: 500 Kč',
        referenceId: `uctarna-${ID}`,
      }),
    );
  });

  it('vratka už připsané platby: jen varování, kredit se neodebírá', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid({ refundedAmountHalere: 20_000 }));

    const result = await syncPaymentRequest(
      config,
      local({ status: 'paid', paidAmountCzk: 50_000, creditedAt: new Date() }),
    );

    expect(result.outcome).toBe('already_credited');
    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(ID));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('user-1'));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('200 Kč z 500 Kč – kredit zkontrolovat ručně'),
    );
  });

  it('vratka ještě před připsáním: nepřipíše se, ručně', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid({ refundedAmountHalere: 50_000 }));

    const result = await syncPaymentRequest(config, local());

    expect(result.outcome).toBe('manual');
    expect(mockCreateTransaction).not.toHaveBeenCalled();
    expect(mockUpdateMany).toHaveBeenCalledWith(MARK_MANUAL);
  });

  it('požadavek řešený ručně se připíše, jakmile ho Účtárna hlásí jako řádně zaplacený', async () => {
    mockGetPaymentRequest.mockResolvedValue(paid());

    const result = await syncPaymentRequest(config, local({ status: 'manual' }));

    expect(result.outcome).toBe('credited');
    expect(mockCreateTransaction).toHaveBeenCalledTimes(1);
  });

  it('nezaplacený požadavek si z Účtárny obnoví ověřený odkaz na kartu', async () => {
    mockGetPaymentRequest.mockResolvedValue(
      remote({ payment: { account: 'a', iban: 'b', spayd: 'SPD*1.0', cardUrl: CARD_URL } }),
    );
    await syncPaymentRequest(config, local());
    expect(mockUpdateMany.mock.calls[0]![0].data.cardUrl).toBe(CARD_URL);

    mockUpdateMany.mockClear();
    mockGetPaymentRequest.mockResolvedValue(
      remote({
        payment: { account: 'a', iban: 'b', spayd: 'SPD*1.0', cardUrl: 'https://evil.example/x' },
      }),
    );
    await syncPaymentRequest(config, local({ cardUrl: CARD_URL }));
    expect(mockUpdateMany.mock.calls[0]![0].data.cardUrl).toBeNull();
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
    // Čekající jen v platnosti – ty se ověřují pokaždé.
    expect(mockFindMany.mock.calls[0]![0].where).toEqual({
      userId: 'user-1',
      status: 'pending',
      expiresAt: { gt: expect.any(Date) },
    });
    // Uzavřené a „pending“ po lhůtě (neověřitelné) jen občas a jen v okně.
    const lateWhere = mockFindMany.mock.calls[1]![0].where;
    expect(lateWhere.userId).toBe('user-1');
    expect(lateWhere.createdAt).toEqual({ gt: expect.any(Date) });
    // Čekající i pozdní od nejdéle neověřených – časový strop tak nikoho nevyhladoví.
    const rotation = { lastCheckedAt: { sort: 'asc', nulls: 'first' } };
    expect(mockFindMany.mock.calls[0]![0].orderBy).toEqual(rotation);
    expect(mockFindMany.mock.calls[1]![0].orderBy).toEqual(rotation);
    expect(lateWhere.AND[0].OR).toEqual([
      { status: { in: ['expired', 'cancelled', 'manual'] } },
      { status: 'pending', expiresAt: { lte: expect.any(Date) } },
    ]);
    expect(lateWhere.AND[1].OR).toEqual([
      { lastCheckedAt: null },
      { lastCheckedAt: { lt: expect.any(Date) } },
    ]);
  });

  it('požadavek, který Účtárna nezná (404), zaznamená pokus a pokračuje dalším', async () => {
    mockFindMany.mockResolvedValueOnce([local(), local({ id: 'pr-2' })]).mockResolvedValueOnce([]);
    mockGetPaymentRequest
      .mockRejectedValueOnce(new UctarnaError('not_found', 'HTTP 404', 404))
      .mockResolvedValueOnce(remote());

    const summary = await checkUserPayments(config, 'user-1');

    expect(summary).toEqual({ credited: 0, failed: 1 });
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 'pr-1' },
      data: { lastCheckedAt: expect.any(Date) },
    });
    expect(mockGetPaymentRequest).toHaveBeenCalledTimes(2);
  });

  it('po vyčerpání časového stropu skončí a výsledek označí za neúplný', async () => {
    mockFindMany
      .mockResolvedValueOnce([local(), local({ id: 'pr-2' }), local({ id: 'pr-3' })])
      .mockResolvedValueOnce([]);
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    // První dotaz trvá 16 s – přes strop 15 s.
    mockGetPaymentRequest.mockImplementation(async () => {
      clock += 16_000;
      return remote();
    });

    const summary = await checkUserPayments(config, 'user-1');

    expect(summary).toEqual({ credited: 0, failed: 1 });
    expect(mockGetPaymentRequest).toHaveBeenCalledTimes(1);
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

  it('odkaz na kartu jen u čekajícího; ručně řešený nemá QR ani kartu', () => {
    const now = new Date('2027-01-14T00:00:00Z');
    expect(toView(local({ cardUrl: CARD_URL }), now).cardUrl).toBe(CARD_URL);
    expect(toView(local({ cardUrl: CARD_URL, status: 'paid' }), now).cardUrl).toBeNull();
    expect(toView(local({ cardUrl: CARD_URL, status: 'manual' }), now)).toMatchObject({
      status: 'manual',
      spayd: null,
      cardUrl: null,
    });
    expect(
      toView(local({ cardUrl: CARD_URL }), new Date('2027-02-01T00:00:00Z')).cardUrl,
    ).toBeNull();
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

describe('buildReturnUrl', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('skládá adresu z NEXTAUTH_URL, jazyka a id platby', () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://aisedlacek.com/');
    expect(buildReturnUrl('cs', 'abc-123')).toBe(
      'https://aisedlacek.com/cs/workspace/billing?payment=abc-123',
    );
    expect(buildReturnUrl('en', 'a b')).toBe(
      'https://aisedlacek.com/en/workspace/billing?payment=a%20b',
    );
  });

  it('http jen lokálně; jinak se returnUrl neposílá (Účtárna by požadavek odmítla)', () => {
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3003');
    expect(buildReturnUrl('cs', 'p1')).toBe(
      'http://localhost:3003/cs/workspace/billing?payment=p1',
    );
    vi.stubEnv('NEXTAUTH_URL', 'http://aisedlacek.com');
    expect(buildReturnUrl('cs', 'p1')).toBeUndefined();
    vi.stubEnv('NEXTAUTH_URL', '');
    expect(buildReturnUrl('cs', 'p1')).toBeUndefined();
  });
});
