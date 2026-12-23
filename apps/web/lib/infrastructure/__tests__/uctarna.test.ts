import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cancelPaymentRequest,
  createPaymentRequest,
  formatCzkAmount,
  getPaymentRequest,
  getUctarnaConfig,
  isUctarnaEnabled,
  parseCzkAmount,
  parsePaymentRequest,
  trustedCardUrl,
  UctarnaError,
  verifyWebhookSignature,
} from '@/lib/infrastructure/uctarna';

// Klient Účtárny: konfigurace z prostředí, tvar požadavků a odpovědí podle
// kontraktu (README Účtárny), chyby bez úniku klíče a podpis webhooku.

const ID = '0b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c11';
const API_KEY = 'uct_aisedlacek_tajny-klic';
const config = {
  baseUrl: 'https://uctarna.test',
  apiKey: API_KEY,
  publicOrigin: 'https://uctarna.test',
};

function remote(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    reference: 'aisedlacek-topup-1',
    description: 'Dobití kreditu AI Sedláček',
    status: 'pending',
    amount: '500.00',
    currency: 'CZK',
    vatRate: 21,
    variableSymbol: '1300000001',
    expiresAt: '2027-01-20T12:00:00.000Z',
    paidAt: null,
    paidAmount: null,
    payer: null,
    createdAt: '2027-01-13T12:00:00.000Z',
    metadata: { userId: 'user-1' },
    payment: {
      account: '2803462929/2010',
      iban: 'CZ3920100000002803462929',
      spayd: 'SPD*1.0*ACC:CZ3920100000002803462929*AM:500.00*CC:CZK*X-VS:1300000001',
      qrUrl: `/api/v1/payment-requests/${ID}/qr.png`,
    },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const mockFetch = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mockFetch);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getUctarnaConfig', () => {
  it('vrátí null bez adresy nebo klíče', () => {
    vi.stubEnv('UCTARNA_URL', '');
    vi.stubEnv('UCTARNA_API_KEY', API_KEY);
    expect(getUctarnaConfig()).toBeNull();

    vi.stubEnv('UCTARNA_URL', 'https://uctarna.test');
    vi.stubEnv('UCTARNA_API_KEY', '');
    expect(getUctarnaConfig()).toBeNull();
    expect(isUctarnaEnabled()).toBe(false);
  });

  it('ořízne koncové lomítko a mezery', () => {
    vi.stubEnv('UCTARNA_URL', ' https://uctarna.test/ ');
    vi.stubEnv('UCTARNA_API_KEY', ` ${API_KEY} `);
    expect(getUctarnaConfig()).toEqual({
      baseUrl: 'https://uctarna.test',
      apiKey: API_KEY,
      publicOrigin: 'https://uctarna.test',
    });
    expect(isUctarnaEnabled()).toBe(true);
  });

  it('http povolí jen na loopback', () => {
    vi.stubEnv('UCTARNA_API_KEY', API_KEY);
    vi.stubEnv('UCTARNA_URL', 'http://127.0.0.1:3040');
    expect(getUctarnaConfig()?.baseUrl).toBe('http://127.0.0.1:3040');
    vi.stubEnv('UCTARNA_URL', 'http://uctarna.test');
    expect(getUctarnaConfig()).toBeNull();
  });

  it.each([
    'nesmysl',
    'ftp://uctarna.test',
    'https://user:pass@uctarna.test',
    'https://u.test/?a=1',
  ])('odmítne adresu %s', (url) => {
    vi.stubEnv('UCTARNA_API_KEY', API_KEY);
    vi.stubEnv('UCTARNA_URL', url);
    expect(getUctarnaConfig()).toBeNull();
  });
});

describe('veřejná adresa Účtárny a odkaz na platbu kartou', () => {
  const cardUrl = `https://platby.example.cz/platba/${ID}/karta`;
  const withCard = (
    url: string | null,
  ): {
    id: string;
    payment: { account: string; iban: string; spayd: string; cardUrl: string | null };
  } => ({
    id: ID,
    payment: { account: 'a', iban: 'b', spayd: 'SPD*1.0', cardUrl: url },
  });

  it('veřejný origin: UCTARNA_PUBLIC_URL, jinak https UCTARNA_URL, na loopbacku žádný', () => {
    vi.stubEnv('UCTARNA_API_KEY', API_KEY);
    vi.stubEnv('UCTARNA_URL', 'http://127.0.0.1:3040');
    expect(getUctarnaConfig()?.publicOrigin).toBeNull();

    vi.stubEnv('UCTARNA_PUBLIC_URL', 'https://platby.example.cz/');
    expect(getUctarnaConfig()).toMatchObject({
      baseUrl: 'http://127.0.0.1:3040',
      publicOrigin: 'https://platby.example.cz',
    });

    // Nešifrovaná veřejná adresa se nepoužije (API funguje dál, karta ne).
    vi.stubEnv('UCTARNA_PUBLIC_URL', 'http://platby.example.cz');
    expect(getUctarnaConfig()).toMatchObject({ publicOrigin: null });
  });

  it('pustí jen https odkaz na veřejném originu a na platbu tohoto požadavku', () => {
    const cfg = { ...config, publicOrigin: 'https://platby.example.cz' };
    expect(trustedCardUrl(cfg, withCard(cardUrl))).toBe(cardUrl);
    expect(trustedCardUrl(cfg, withCard(null))).toBeNull();
  });

  it.each([
    ['jiný hostitel', `https://evil.example/platba/${ID}/karta`],
    ['podobný hostitel', `https://platby.example.cz.evil.example/platba/${ID}/karta`],
    ['http', `http://platby.example.cz/platba/${ID}/karta`],
    [
      'jiný požadavek',
      'https://platby.example.cz/platba/1b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c22/karta',
    ],
    ['jiná cesta', 'https://platby.example.cz/login'],
    ['parametry navíc', `https://platby.example.cz/platba/${ID}/karta?next=https://evil.example`],
    ['přihlašovací údaje', `https://platby.example.cz@evil.example/platba/${ID}/karta`],
    ['javascript:', 'javascript:alert(1)'],
    ['nesmysl', 'karta'],
  ])('zahodí odkaz: %s', (_name, url) => {
    const cfg = { ...config, publicOrigin: 'https://platby.example.cz' };
    expect(trustedCardUrl(cfg, withCard(url))).toBeNull();
  });

  it('bez známé veřejné adresy se karta nenabízí', () => {
    expect(trustedCardUrl({ ...config, publicOrigin: null }, withCard(cardUrl))).toBeNull();
  });

  it('parsePaymentRequest předá cardUrl neověřený, chybějící jako null', () => {
    expect(parsePaymentRequest(remote())?.payment.cardUrl).toBeNull();
    const withUrl = remote();
    (withUrl.payment as Record<string, unknown>).cardUrl = cardUrl;
    (withUrl.payment as Record<string, unknown>).pageUrl = `https://platby.example.cz/platba/${ID}`;
    expect(parsePaymentRequest(withUrl)?.payment.cardUrl).toBe(cardUrl);
  });
});

describe('částky', () => {
  it('převádí desetinný řetězec na haléře a zpět', () => {
    expect(parseCzkAmount('199.00')).toBe(19_900);
    expect(parseCzkAmount('0.05')).toBe(5);
    expect(formatCzkAmount(50_000)).toBe('500.00');
    expect(formatCzkAmount(19_905)).toBe('199.05');
  });

  it.each(['199', '199.0', '199,00', '-5.00', '1e3', ' 5.00', '', 5, null])(
    'odmítne %s',
    (value) => {
      expect(parseCzkAmount(value)).toBeNull();
    },
  );
});

describe('parsePaymentRequest', () => {
  it('přečte čekající požadavek', () => {
    const parsed = parsePaymentRequest(remote());
    expect(parsed).toMatchObject({
      id: ID,
      status: 'pending',
      amountHalere: 50_000,
      paidAmountHalere: null,
      payer: null,
      variableSymbol: '1300000001',
      metadata: { userId: 'user-1' },
    });
    expect(parsed?.expiresAt?.toISOString()).toBe('2027-01-20T12:00:00.000Z');
  });

  it('přečte zaplacený požadavek s plátcem a jinou zaplacenou částkou', () => {
    const parsed = parsePaymentRequest(
      remote({
        status: 'paid',
        paidAt: '2027-01-15T08:00:00.000Z',
        paidAmount: '450.50',
        payer: {
          account: '123456789/0100',
          name: 'Jan Novák',
          transactionId: 'fio:27123456789',
          bookedOn: '2027-01-15',
        },
      }),
    );
    expect(parsed?.paidAmountHalere).toBe(45_050);
    expect(parsed?.payer).toEqual({
      method: 'bank',
      test: false,
      account: '123456789/0100',
      name: 'Jan Novák',
      transactionId: 'fio:27123456789',
      bookedOn: '2027-01-15',
    });
    // Starší Účtárna `refundedAmount` neposílá.
    expect(parsed?.refundedAmountHalere).toBe(0);
  });

  it('přečte platbu kartou: způsob, testovací režim a vratku', () => {
    const parsed = parsePaymentRequest(
      remote({
        status: 'paid',
        paidAt: '2027-01-15T08:00:00.000Z',
        paidAmount: '500.00',
        refundedAmount: '120.50',
        payer: {
          method: 'card',
          account: null,
          name: 'Jan Novák',
          transactionId: 'stripe:pi_123',
          bookedOn: '2027-01-15',
          test: true,
        },
      }),
    );
    expect(parsed?.payer).toMatchObject({ method: 'card', test: true, account: null });
    expect(parsed?.refundedAmountHalere).toBe(12_050);
    expect(parsePaymentRequest(remote({ refundedAmount: '0.00' }))?.refundedAmountHalere).toBe(0);
  });

  it.each([
    ['neznámý stav', { status: 'refunded' }],
    ['id, které není UUID', { id: '../../admin' }],
    ['částku mimo formát', { amount: 500 }],
    ['zaplacenou částku mimo formát', { paidAmount: 'hodně' }],
    ['VS s písmeny', { variableSymbol: '13A' }],
    ['chybějící platební údaje', { payment: null }],
    ['SPAYD, který nezačíná SPD*', { payment: { account: 'a', iban: 'b', spayd: 'javascript:1' } }],
    ['neplatné datum', { expiresAt: 'zítra' }],
    ['vratku mimo formát', { refundedAmount: 12 }],
    [
      'příznak testovací platby, který není boolean',
      { payer: { transactionId: 'stripe:pi_1', bookedOn: '2027-01-15', test: 'false' } },
    ],
    [
      'neznámý způsob platby',
      { payer: { transactionId: 'x:1', bookedOn: '2027-01-15', method: 'crypto' } },
    ],
  ])('odmítne %s', (_name, overrides) => {
    expect(parsePaymentRequest(remote(overrides))).toBeNull();
  });

  it('odmítne ne-objekt', () => {
    expect(parsePaymentRequest(null)).toBeNull();
    expect(parsePaymentRequest([remote()])).toBeNull();
  });
});

describe('volání API', () => {
  it('založí požadavek: Bearer klíč, částka jako řetězec, bez následování přesměrování', async () => {
    mockFetch.mockResolvedValue(jsonResponse(remote(), 201));

    const created = await createPaymentRequest(config, {
      reference: 'aisedlacek-topup-1',
      amountHalere: 50_000,
      description: 'Dobití kreditu AI Sedláček',
      expiresAt: new Date('2027-01-20T12:00:00Z'),
      returnUrl: 'https://aisedlacek.test/cs/workspace/billing?payment=p1',
      metadata: { userId: 'user-1' },
    });

    expect(created.variableSymbol).toBe('1300000001');
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://uctarna.test/api/v1/payment-requests');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(init.body)).toEqual({
      reference: 'aisedlacek-topup-1',
      amount: '500.00',
      currency: 'CZK',
      description: 'Dobití kreditu AI Sedláček',
      expiresAt: '2027-01-20T12:00:00.000Z',
      returnUrl: 'https://aisedlacek.test/cs/workspace/billing?payment=p1',
      metadata: { userId: 'user-1' },
    });
  });

  it('bez returnUrl pole v těle vůbec neposílá', async () => {
    mockFetch.mockResolvedValue(jsonResponse(remote(), 201));

    await createPaymentRequest(config, {
      reference: 'aisedlacek-topup-1',
      amountHalere: 50_000,
      description: 'x',
      expiresAt: new Date('2027-01-20T12:00:00Z'),
      metadata: { userId: 'user-1' },
    });

    expect(JSON.parse(mockFetch.mock.calls[0]![1].body)).not.toHaveProperty('returnUrl');
  });

  it('čte stav podle id a ruší požadavek', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(remote({ status: 'expired' })));
    expect((await getPaymentRequest(config, ID)).status).toBe('expired');
    expect(mockFetch.mock.calls[0]![0]).toBe(`https://uctarna.test/api/v1/payment-requests/${ID}`);
    expect(mockFetch.mock.calls[0]![1].method).toBe('GET');

    mockFetch.mockResolvedValueOnce(jsonResponse(remote({ status: 'cancelled' })));
    expect((await cancelPaymentRequest(config, ID)).status).toBe('cancelled');
    expect(mockFetch.mock.calls[1]![0]).toBe(
      `https://uctarna.test/api/v1/payment-requests/${ID}/cancel`,
    );
    expect(mockFetch.mock.calls[1]![1].method).toBe('POST');
  });

  it('id, které není UUID, do adresy nepustí', async () => {
    await expect(getPaymentRequest(config, '../admin')).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'unauthorized'],
    [404, 'not_found'],
    [422, 'rejected'],
    [500, 'unavailable'],
    [418, 'invalid_response'],
  ])('HTTP %s → chyba %s se zprávou Účtárny', async (status, kind) => {
    mockFetch.mockResolvedValue(
      jsonResponse({ error: 'Uhrazený požadavek nejde zrušit.' }, status),
    );

    const err = await cancelPaymentRequest(config, ID).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UctarnaError);
    expect(err).toMatchObject({ kind, status });
    expect((err as Error).message).toContain('Uhrazený požadavek nejde zrušit.');
  });

  it('výpadek spojení → unavailable, zpráva neobsahuje klíč', async () => {
    mockFetch.mockRejectedValue(new TypeError(`fetch failed: Bearer ${API_KEY}`));

    const err = await getPaymentRequest(config, ID).catch((e: unknown) => e);

    expect(err).toMatchObject({ kind: 'unavailable', status: null });
    expect((err as Error).message).not.toContain(API_KEY);
    expect(String((err as Error).stack)).not.toContain(API_KEY);
  });

  it('odpověď v nečekaném tvaru → invalid_response', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ ok: true }));
    await expect(getPaymentRequest(config, ID)).rejects.toMatchObject({ kind: 'invalid_response' });

    mockFetch.mockResolvedValue(new Response('<html>proxy</html>', { status: 200 }));
    await expect(getPaymentRequest(config, ID)).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});

describe('verifyWebhookSignature', () => {
  const secret = 'a'.repeat(64);
  const body = '{"event":"payment_request.paid","paymentRequest":{"id":"x"}}';
  const sign = (text: string, key = secret): string =>
    `sha256=${createHmac('sha256', key).update(text).digest('hex')}`;

  it('přijme platný podpis syrového těla', () => {
    expect(verifyWebhookSignature(body, sign(body), secret)).toBe(true);
  });

  it('odmítne podpis jiného těla, jiným tajemstvím, chybějící a zkomolený', () => {
    expect(verifyWebhookSignature(`${body} `, sign(body), secret)).toBe(false);
    expect(verifyWebhookSignature(body, sign(body, 'jine-tajemstvi'), secret)).toBe(false);
    expect(verifyWebhookSignature(body, null, secret)).toBe(false);
    expect(verifyWebhookSignature(body, '', secret)).toBe(false);
    expect(verifyWebhookSignature(body, 'sha256=abc', secret)).toBe(false);
    expect(verifyWebhookSignature(body, sign(body).replace('sha256=', 'sha1='), secret)).toBe(
      false,
    );
    expect(verifyWebhookSignature(body, sign(body), '')).toBe(false);
  });
});
