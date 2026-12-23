import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import cs from '@/messages/cs.json';

// Routy plateb převodem: založení požadavku v Účtárně (meze částky, limity),
// zrušení (jen vlastní požadavek) a ověření na vyžádání.

// ── Mocks ────────────────────────────────────────────────

const mockAuth = vi.fn();
vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: () => mockAuth(),
}));

const mockCount = vi.fn();
const mockCreate = vi.fn();
const mockFindFirst = vi.fn();
const mockFindUnique = vi.fn();
const mockFindMany = vi.fn();
const mockUpdateMany = vi.fn();
const mockExecuteRaw = vi.fn();
vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    // Transakce založení: zámek uživatele, závazný přepočet stropu, zápis.
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: (...args: unknown[]) => mockExecuteRaw(...args),
        paymentRequest: {
          count: (...args: unknown[]) => mockCount(...args),
          create: (...args: unknown[]) => mockCreate(...args),
        },
      }),
    paymentRequest: {
      count: (...args: unknown[]) => mockCount(...args),
      create: (...args: unknown[]) => mockCreate(...args),
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      findMany: (...args: unknown[]) => mockFindMany(...args),
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
    },
  },
}));

const mockGetTokenBalance = vi.fn();
vi.mock('@/lib/infrastructure/billing', () => ({
  getTokenBalance: (...args: unknown[]) => mockGetTokenBalance(...args),
  createTransaction: vi.fn(),
  czkToTokens: (halere: number) => halere * 10,
}));

const mockCreateRemote = vi.fn();
const mockCancelRemote = vi.fn();
const mockGetRemote = vi.fn();
vi.mock('@/lib/infrastructure/uctarna', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/infrastructure/uctarna')>();
  return {
    ...actual,
    createPaymentRequest: (...args: unknown[]) => mockCreateRemote(...args),
    cancelPaymentRequest: (...args: unknown[]) => mockCancelRemote(...args),
    getPaymentRequest: (...args: unknown[]) => mockGetRemote(...args),
  };
});

import { GET, POST } from '@/app/api/billing/payments/route';
import { POST as CANCEL } from '@/app/api/billing/payments/[id]/cancel/route';
import { POST as CHECK } from '@/app/api/billing/payments/check/route';
import { resetRateLimit } from '@/lib/infrastructure/rate-limit';
import { UctarnaError } from '@/lib/infrastructure/uctarna';

// ── Helpers ──────────────────────────────────────────────

const ID = '0b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c11';
const CARD_URL = `https://uctarna.test/platba/${ID}/karta`;
const SPAYD = 'SPD*1.0*ACC:CZ3920100000002803462929*AM:500.00*CC:CZK*X-VS:1300000001';

function createRequest(body: string): Request {
  return new Request('http://localhost/api/billing/payments', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'x-locale': 'cs' },
  });
}

function cancelRequest(): Request {
  return new Request('http://localhost/api/billing/payments/pr-1/cancel', {
    method: 'POST',
    headers: { 'x-locale': 'cs' },
  });
}

const ctx = { params: Promise.resolve({ id: 'pr-1' }) };

function remote(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    reference: 'will-be-replaced',
    status: 'pending',
    amountHalere: 50_000,
    currency: 'CZK',
    variableSymbol: '1300000001',
    expiresAt: null,
    paidAt: null,
    paidAmountHalere: null,
    refundedAmountHalere: 0,
    payer: null,
    metadata: { userId: 'user-1' },
    payment: {
      account: '2803462929/2010',
      iban: 'CZ3920100000002803462929',
      spayd: SPAYD,
      cardUrl: CARD_URL,
    },
    ...overrides,
  };
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pr-1',
    userId: 'user-1',
    uctarnaId: ID,
    reference: 'aisedlacek-topup-1',
    amountCzk: 50_000,
    variableSymbol: '1300000001',
    account: '2803462929/2010',
    iban: 'CZ3920100000002803462929',
    spayd: SPAYD,
    cardUrl: null,
    status: 'pending',
    paidAmountCzk: null,
    expiresAt: new Date(Date.now() + 86_400_000),
    paidAt: null,
    creditedAt: null,
    lastCheckedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('UCTARNA_URL', 'https://uctarna.test');
  vi.stubEnv('UCTARNA_API_KEY', 'uct_x');
  vi.stubEnv('NEXTAUTH_URL', 'https://aisedlacek.test');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  resetRateLimit('bank-payment-create:user-1');
  resetRateLimit('bank-payment-check:user-1');
  resetRateLimit('bank-payment-cancel:user-1');
  mockAuth.mockResolvedValue({ userId: 'user-1' });
  mockCount.mockResolvedValue(0);
  mockFindMany.mockResolvedValue([]);
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockGetTokenBalance.mockResolvedValue(1_000);
  // Účtárna vrací referenci, kterou dostala.
  mockCreateRemote.mockImplementation(async (_config: unknown, input: { reference: string }) =>
    remote({ reference: input.reference }),
  );
  mockCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
    row({ ...data }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ── Tests ────────────────────────────────────────────────

describe('POST /api/billing/payments', () => {
  it('založí požadavek v Účtárně a uloží ho uživateli', async () => {
    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(201);
    const input = mockCreateRemote.mock.calls[0]![1];
    expect(input).toMatchObject({
      amountHalere: 50_000,
      metadata: { userId: 'user-1' },
    });
    expect(input.reference).toMatch(/^aisedlacek-topup-[0-9a-f-]{36}$/);
    // Návrat z platby kartou: stránka dobíjení v jazyce uživatele s id lokálního
    // záznamu – z konfigurace serveru, ne z hlavičky Host.
    const paymentId = input.reference.replace('aisedlacek-topup-', '');
    expect(input.returnUrl).toBe(
      `https://aisedlacek.test/cs/workspace/billing?payment=${paymentId}`,
    );
    // Platnost týden.
    expect(input.expiresAt.getTime() - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    expect(input.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(7 * 86_400_000);

    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: paymentId,
        userId: 'user-1',
        uctarnaId: ID,
        cardUrl: CARD_URL,
        reference: input.reference,
        amountCzk: 50_000,
        variableSymbol: '1300000001',
        spayd: SPAYD,
        status: 'pending',
      }),
    });

    const body = await res.json();
    expect(body.request).toMatchObject({
      id: paymentId,
      status: 'pending',
      amountCzk: 50_000,
      variableSymbol: '1300000001',
      account: '2803462929/2010',
      spayd: SPAYD,
      // Odkaz na kartu dostane jen vlastník požadavku (nese id z Účtárny).
      cardUrl: CARD_URL,
    });
    expect(JSON.stringify(body)).not.toContain('uct_x');
  });

  it('adresa návratu nevychází z hlavičky Host', async () => {
    const req = new Request('http://evil.example/api/billing/payments', {
      method: 'POST',
      body: JSON.stringify({ amountCzk: 500 }),
      headers: { 'content-type': 'application/json', host: 'evil.example', 'x-locale': 'en' },
    });

    await POST(req);

    expect(mockCreateRemote.mock.calls[0]![1].returnUrl).toMatch(
      /^https:\/\/aisedlacek\.test\/en\/workspace\/billing\?payment=/,
    );
  });

  it.each([
    ['na cizího hostitele', 'https://evil.example/platba/x/karta'],
    ['na jiný požadavek', 'https://uctarna.test/platba/1b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c22/karta'],
    ['chybí (karta v Účtárně není zapnutá)', null],
  ])('odkaz na kartu %s se neuloží ani nevrátí', async (_name, cardUrl) => {
    mockCreateRemote.mockImplementation(async (_c: unknown, input: { reference: string }) =>
      remote({
        reference: input.reference,
        payment: { account: 'a', iban: 'b', spayd: SPAYD, cardUrl },
      }),
    );

    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(201);
    expect(mockCreate.mock.calls[0]![0].data.cardUrl).toBeNull();
    expect((await res.json()).request.cardUrl).toBeNull();
  });

  it.each([
    ['pod minimem', 99],
    ['nad maximem', 10_001],
    ['desetinná', 150.5],
    ['řetězec', '500'],
    ['null', null],
  ])('částku %s odmítne 400 a Účtárnu nevolá', async (_name, amountCzk) => {
    const res = await POST(createRequest(JSON.stringify({ amountCzk })));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: cs.api.invalidPaymentAmount });
    expect(mockCreateRemote).not.toHaveBeenCalled();
  });

  it('neplatný JSON → 400', async () => {
    const res = await POST(createRequest('{nope'));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: cs.api.invalidJson });
  });

  it('nepřihlášený → 401', async () => {
    mockAuth.mockResolvedValue({ error: new Response(null, { status: 401 }) });
    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));
    expect(res.status).toBe(401);
    expect(mockCreateRemote).not.toHaveBeenCalled();
  });

  it('bez konfigurace Účtárny → 503', async () => {
    vi.stubEnv('UCTARNA_API_KEY', '');
    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: cs.api.bankTransferNotConfigured });
  });

  it('nejvýš 3 nezaplacené požadavky najednou → 409', async () => {
    mockCount.mockResolvedValue(3);

    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(409);
    expect(mockCount.mock.calls[0]![0].where).toMatchObject({
      userId: 'user-1',
      status: 'pending',
    });
    expect(mockCreateRemote).not.toHaveBeenCalled();
  });

  it('souběh: strop se závazně počítá pod zámkem uživatele, požadavek navíc se zruší', async () => {
    // Předběžná kontrola ještě projde, souběžné založení mezitím strop naplní.
    mockCount.mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    mockCancelRemote.mockResolvedValue(remote({ status: 'cancelled' }));

    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(409);
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockCancelRemote).toHaveBeenCalledWith(expect.anything(), ID);
  });

  it('šesté založení v okně → 429', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await POST(createRequest(JSON.stringify({ amountCzk: 500 })))).status).toBe(201);
    }

    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(429);
    expect(mockCreateRemote).toHaveBeenCalledTimes(5);
  });

  it('výpadek spojení zopakuje jednou se stejnou referencí', async () => {
    mockCreateRemote.mockRejectedValueOnce(new UctarnaError('unavailable', 'timeout'));

    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(201);
    expect(mockCreateRemote).toHaveBeenCalledTimes(2);
    expect(mockCreateRemote.mock.calls[0]![1].reference).toBe(
      mockCreateRemote.mock.calls[1]![1].reference,
    );
  });

  it('chyba Účtárny → 502 bez detailu, nic se neuloží', async () => {
    mockCreateRemote.mockRejectedValue(new UctarnaError('unauthorized', 'HTTP 401: klíč', 401));

    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: cs.api.bankTransferUnavailable });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('požadavek na jinou částku, než byla zadána, uživateli neukáže', async () => {
    mockCreateRemote.mockImplementation(async (_c: unknown, input: { reference: string }) =>
      remote({ reference: input.reference, amountHalere: 5_000 }),
    );

    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(502);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('selhání uložení: požadavek se v Účtárně zruší', async () => {
    mockCreate.mockRejectedValue(new Error('db down'));
    mockCancelRemote.mockResolvedValue(remote({ status: 'cancelled' }));

    const res = await POST(createRequest(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(500);
    expect(mockCancelRemote).toHaveBeenCalledWith(expect.anything(), ID);
  });
});

describe('GET /api/billing/payments', () => {
  it('vrátí jen požadavky přihlášeného uživatele', async () => {
    mockFindMany.mockResolvedValueOnce([row()]).mockResolvedValueOnce([]);

    const res = await GET();

    expect(res.status).toBe(200);
    expect((await res.json()).requests).toHaveLength(1);
    for (const call of mockFindMany.mock.calls) {
      expect(call[0].where.userId).toBe('user-1');
    }
  });
});

describe('POST /api/billing/payments/[id]/cancel', () => {
  it('cizí nebo neznámý požadavek → 404, Účtárna se nevolá', async () => {
    mockFindFirst.mockResolvedValue(null);

    const res = await CANCEL(cancelRequest(), ctx);

    expect(res.status).toBe(404);
    // Hledá se vždy s vlastníkem.
    expect(mockFindFirst).toHaveBeenCalledWith({ where: { id: 'pr-1', userId: 'user-1' } });
    expect(mockCancelRemote).not.toHaveBeenCalled();
  });

  it('zruší nezaplacený požadavek v Účtárně i lokálně', async () => {
    mockFindFirst.mockResolvedValue(row());
    mockCancelRemote.mockResolvedValue(remote({ status: 'cancelled' }));
    mockFindUnique.mockResolvedValue(row({ status: 'cancelled' }));

    const res = await CANCEL(cancelRequest(), ctx);

    expect(res.status).toBe(200);
    expect(mockCancelRemote).toHaveBeenCalledWith(expect.anything(), ID);
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { id: 'pr-1', status: { not: 'paid' } },
      data: expect.objectContaining({ status: 'cancelled' }),
    });
    expect((await res.json()).request).toMatchObject({ status: 'cancelled', spayd: null });
  });

  it('zaplacený požadavek neruší a Účtárnu nevolá', async () => {
    mockFindFirst.mockResolvedValue(row({ status: 'paid', paidAmountCzk: 50_000 }));

    const res = await CANCEL(cancelRequest(), ctx);

    expect(res.status).toBe(200);
    expect((await res.json()).request.status).toBe('paid');
    expect(mockCancelRemote).not.toHaveBeenCalled();
  });

  it('Účtárna zrušení odmítne (mezitím zaplaceno) → platba se ověří a připíše', async () => {
    mockFindFirst.mockResolvedValue(row());
    mockCancelRemote.mockRejectedValue(new UctarnaError('rejected', 'HTTP 422', 422));
    mockGetRemote.mockResolvedValue(
      remote({
        reference: 'aisedlacek-topup-1',
        status: 'paid',
        paidAmountHalere: 50_000,
        paidAt: new Date(),
      }),
    );
    mockFindUnique.mockResolvedValue(row({ status: 'paid', paidAmountCzk: 50_000 }));

    const res = await CANCEL(cancelRequest(), ctx);

    expect(res.status).toBe(200);
    expect((await res.json()).request.status).toBe('paid');
    expect(mockUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'pr-1', creditedAt: null } }),
    );
  });

  it('jedenácté zrušení v okně → 429, Účtárna se nevolá', async () => {
    mockFindFirst.mockResolvedValue(row());
    mockCancelRemote.mockResolvedValue(remote({ status: 'cancelled' }));
    mockFindUnique.mockResolvedValue(row({ status: 'cancelled' }));
    for (let i = 0; i < 10; i++) {
      expect((await CANCEL(cancelRequest(), ctx)).status).toBe(200);
    }

    const res = await CANCEL(cancelRequest(), ctx);

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: cs.api.rateLimited });
    expect(mockCancelRemote).toHaveBeenCalledTimes(10);
  });

  it('výpadek Účtárny → 502, lokální stav se nemění', async () => {
    mockFindFirst.mockResolvedValue(row());
    mockCancelRemote.mockRejectedValue(new UctarnaError('unavailable', 'timeout'));

    const res = await CANCEL(cancelRequest(), ctx);

    expect(res.status).toBe(502);
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });
});

describe('POST /api/billing/payments/check', () => {
  it('vrátí počet připsaných plateb, zůstatek a přehled', async () => {
    const res = await CHECK();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      credited: 0,
      incomplete: false,
      balance: 1_000,
      requests: [],
    });
  });

  it('druhé ověření hned po prvním → 429', async () => {
    expect((await CHECK()).status).toBe(200);
    const res = await CHECK();
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('rate_limited');
  });

  it('bez konfigurace → 503', async () => {
    vi.stubEnv('UCTARNA_URL', '');
    const res = await CHECK();
    expect(res.status).toBe(503);
  });
});
