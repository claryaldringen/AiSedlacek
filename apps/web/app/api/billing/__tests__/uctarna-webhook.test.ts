import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Webhook Účtárny: podpis nad syrovým tělem, ověření stavu dotazem (ne podle
// těla webhooku), 2xx až po zpracování, opakované doručení bez dvojího připsání.

// ── Mocks ────────────────────────────────────────────────

const mockFindUnique = vi.fn();
vi.mock('@/lib/infrastructure/db', () => ({
  prisma: { paymentRequest: { findUnique: (...args: unknown[]) => mockFindUnique(...args) } },
}));

const mockSync = vi.fn();
vi.mock('@/lib/infrastructure/uctarna-payments', () => ({
  syncPaymentRequest: (...args: unknown[]) => mockSync(...args),
  logSyncError: vi.fn(),
}));

import { POST } from '@/app/api/billing/uctarna-webhook/route';
import { UctarnaError } from '@/lib/infrastructure/uctarna';

// ── Helpers ──────────────────────────────────────────────

const ID = '0b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c11';
const SECRET = 'b'.repeat(64);

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: 'payment_request.paid',
    paymentRequest: {
      id: ID,
      reference: 'aisedlacek-topup-1',
      status: 'paid',
      amount: '500.00',
      paidAmount: '500.00',
      metadata: { userId: 'user-1' },
    },
    ...overrides,
  });
}

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function request(body: string, signature: string | null = sign(body)): Request {
  return new Request('http://localhost/api/billing/uctarna-webhook', {
    method: 'POST',
    body,
    headers: signature ? { 'x-uctarna-signature': signature } : {},
  });
}

const localRow = { id: 'pr-1', userId: 'user-1', uctarnaId: ID };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('UCTARNA_URL', 'https://uctarna.test');
  vi.stubEnv('UCTARNA_API_KEY', 'uct_x');
  vi.stubEnv('UCTARNA_WEBHOOK_SECRET', SECRET);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  mockFindUnique.mockResolvedValue(localRow);
  mockSync.mockResolvedValue({ outcome: 'credited', request: localRow });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ── Tests ────────────────────────────────────────────────

describe('POST /api/billing/uctarna-webhook', () => {
  it('platný podpis: najde požadavek podle id a nechá ho ověřit v Účtárně', async () => {
    const res = await POST(request(payload()));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(mockFindUnique).toHaveBeenCalledWith({ where: { uctarnaId: ID } });
    expect(mockSync).toHaveBeenCalledTimes(1);
    // Synchronizace dostane lokální záznam – částku ani uživatele z těla webhooku nebere.
    expect(mockSync).toHaveBeenCalledWith(
      { baseUrl: 'https://uctarna.test', apiKey: 'uct_x', publicOrigin: 'https://uctarna.test' },
      localRow,
    );
  });

  it('chybějící podpis → 400, nic se nezpracuje', async () => {
    const res = await POST(request(payload(), null));

    expect(res.status).toBe(400);
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
  });

  it.each([
    ['podpis jiným tajemstvím', (body: string) => sign(body, 'c'.repeat(64))],
    ['podpis jiného těla', () => sign('{"event":"payment_request.paid"}')],
    ['zkomolený podpis', () => 'sha256=xyz'],
    ['podpis bez prefixu', (body: string) => sign(body).slice(7)],
  ])('neplatný podpis (%s) → 400, nic se nezpracuje', async (_name, makeSignature) => {
    const body = payload();

    const res = await POST(request(body, makeSignature(body)));

    expect(res.status).toBe(400);
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('opakované doručení projde stejnou cestou a vrátí 200 (idempotenci drží synchronizace)', async () => {
    mockSync
      .mockResolvedValueOnce({ outcome: 'credited', request: localRow })
      .mockResolvedValueOnce({ outcome: 'already_credited', request: localRow });

    const first = await POST(request(payload()));
    const second = await POST(request(payload()));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockSync).toHaveBeenCalledTimes(2);
  });

  it('neznámý požadavek potvrdí (opakování nepomůže) a zapíše do logu', async () => {
    mockFindUnique.mockResolvedValue(null);

    const res = await POST(request(payload()));

    expect(res.status).toBe(200);
    expect(mockSync).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('neznámý požadavek'));
  });

  it('událost expired se zpracuje stejně – stav se přečte z Účtárny', async () => {
    mockSync.mockResolvedValue({ outcome: 'unpaid', request: localRow });

    const res = await POST(request(payload({ event: 'payment_request.expired' })));

    expect(res.status).toBe(200);
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['cizí událost', payload({ event: 'invoice.paid' })],
    ['id, které není UUID', payload({ paymentRequest: { id: "1' OR 1=1" } })],
    ['tělo bez požadavku', JSON.stringify({ event: 'payment_request.paid' })],
    ['JSON, který není objekt', '[]'],
  ])('podepsaná, ale nepoužitelná zpráva (%s) → 200 bez zpracování', async (_name, body) => {
    const res = await POST(request(body));

    expect(res.status).toBe(200);
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('podepsané tělo, které není JSON → 400', async () => {
    const res = await POST(request('ahoj'));
    expect(res.status).toBe(400);
  });

  it('Účtárna při ověření neodpoví → 503, doručení se zopakuje', async () => {
    mockSync.mockRejectedValue(new UctarnaError('unavailable', 'timeout'));

    const res = await POST(request(payload()));

    expect(res.status).toBe(503);
  });

  it('selhání zápisu kreditu → 503, doručení se zopakuje', async () => {
    mockSync.mockRejectedValue(new Error('db down'));

    const res = await POST(request(payload()));

    expect(res.status).toBe(503);
  });

  it('příliš velké tělo → 413', async () => {
    const res = await POST(request('x'.repeat(70 * 1024), 'sha256=' + 'a'.repeat(64)));
    expect(res.status).toBe(413);
  });

  it.each(['UCTARNA_WEBHOOK_SECRET', 'UCTARNA_API_KEY', 'UCTARNA_URL'])(
    'bez %s vrátí 503 a nic nezpracuje',
    async (name) => {
      vi.stubEnv(name, '');

      const res = await POST(request(payload()));

      expect(res.status).toBe(503);
      expect(mockSync).not.toHaveBeenCalled();
    },
  );
});
