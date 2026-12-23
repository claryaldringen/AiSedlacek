import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import cs from '@/messages/cs.json';

// ── Mocks ────────────────────────────────────────────────

const mockSessionCreate = vi.fn();
vi.mock('stripe', () => ({
  // Volá se přes `new` – od vitestu 4 musí být implementace `function`, ne šipková funkce.
  default: vi.fn(function () {
    return { checkout: { sessions: { create: mockSessionCreate } } };
  }),
}));

vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: vi.fn().mockResolvedValue({ userId: 'user-1' }),
}));

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: { user: { findUnique: vi.fn().mockResolvedValue({ email: 'u@example.org' }) } },
}));

import { POST } from '@/app/api/billing/checkout/route';

function request(body: string): Request {
  return new Request('http://localhost/api/billing/checkout', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'x-locale': 'cs' },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  mockSessionCreate.mockResolvedValue({ url: 'https://checkout.stripe.test/s/1' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/billing/checkout', () => {
  it('creates a session for a whole amount in range', async () => {
    const res = await POST(request(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/s/1' });
    const args = mockSessionCreate.mock.calls[0]![0];
    expect(args.line_items[0].price_data).toMatchObject({ currency: 'czk', unit_amount: 50_000 });
    expect(args.metadata).toEqual({ userId: 'user-1' });
  });

  it.each([
    ['below minimum', 99],
    ['above maximum', 10_001],
    ['fractional', 150.5],
    ['string', '500'],
    ['null', null],
    ['NaN-like', 'abc'],
    ['boolean', true],
  ])('rejects amount %s with 400 and never calls Stripe', async (_name, amountCzk) => {
    const res = await POST(request(JSON.stringify({ amountCzk })));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: cs.api.invalidPaymentAmount });
    expect(mockSessionCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid JSON', '{nope'],
    ['empty body', ''],
  ])('returns 400 for %s instead of throwing', async (_name, body) => {
    const res = await POST(request(body));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: cs.api.invalidJson });
  });

  it('returns 400 for a JSON body that is not an object', async () => {
    const res = await POST(request('null'));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: cs.api.invalidPaymentAmount });
  });

  it('does not leak the Stripe error message', async () => {
    mockSessionCreate.mockRejectedValue(new Error('Invalid API Key provided: sk_test_****x'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await POST(request(JSON.stringify({ amountCzk: 500 })));
    errorSpy.mockRestore();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: cs.api.serverError });
  });

  it('returns 503 when Stripe is not configured', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');

    const res = await POST(request(JSON.stringify({ amountCzk: 500 })));

    expect(res.status).toBe(503);
  });
});
