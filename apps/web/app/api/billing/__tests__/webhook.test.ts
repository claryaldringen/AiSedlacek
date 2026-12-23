import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Stripe webhook: připsání kreditu za zaplacenou Checkout session, idempotence
// přes session.id, odmítnutí cizí měny a nezaplacené session, chybějící konfigurace.

// ── Mocks ────────────────────────────────────────────────

const mockConstructEvent = vi.fn();
const mockStripeCtor = vi.fn();
vi.mock('stripe', () => ({
  // Volá se přes `new` – od vitestu 4 musí být implementace `function`, ne šipková funkce.
  default: vi.fn(function (key: unknown) {
    mockStripeCtor(key);
    return { webhooks: { constructEvent: mockConstructEvent } };
  }),
}));

const mockCreateTransaction = vi.fn();
vi.mock('@/lib/infrastructure/billing', () => ({
  createTransaction: (...args: unknown[]) => mockCreateTransaction(...args),
  // 1 Kč = 100 haléřů = 1000 tokenů (jen pro test – skutečný kurz je v packages/db)
  czkToTokens: (halere: number) => halere * 10,
}));

import { POST } from '@/app/api/billing/webhook/route';

// ── Helpers ──────────────────────────────────────────────

function request(signature: string | null = 't=1,v1=abc'): Request {
  return new Request('http://localhost/api/billing/webhook', {
    method: 'POST',
    body: '{"id":"evt_1"}',
    headers: signature ? { 'stripe-signature': signature } : {},
  });
}

function completedSession(overrides: Record<string, unknown> = {}): unknown {
  return {
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_1',
        metadata: { userId: 'user-1' },
        amount_total: 50_000,
        currency: 'czk',
        payment_status: 'paid',
        ...overrides,
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_x');
  mockCreateTransaction.mockResolvedValue({ id: 'tx-1' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ── Tests ────────────────────────────────────────────────

describe('POST /api/billing/webhook', () => {
  it('credits a paid CZK session with the session id as idempotency key', async () => {
    mockConstructEvent.mockReturnValue(completedSession());

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(mockConstructEvent).toHaveBeenCalledWith('{"id":"evt_1"}', 't=1,v1=abc', 'whsec_x');
    expect(mockCreateTransaction).toHaveBeenCalledTimes(1);
    expect(mockCreateTransaction).toHaveBeenCalledWith({
      userId: 'user-1',
      type: 'topup_stripe',
      amount: 500_000,
      amountCzk: 50_000,
      description: 'Dobití kartou: 500 Kč',
      referenceId: 'cs_test_1',
    });
  });

  it('a redelivered event uses the same referenceId (ledger dedups on [userId, referenceId])', async () => {
    mockConstructEvent.mockReturnValue(completedSession());

    await POST(request());
    await POST(request());

    const keys = mockCreateTransaction.mock.calls.map((c) => [
      (c[0] as { userId: string }).userId,
      (c[0] as { referenceId: string }).referenceId,
    ]);
    expect(keys).toEqual([
      ['user-1', 'cs_test_1'],
      ['user-1', 'cs_test_1'],
    ]);
  });

  // Sdílený účet Stripe: platební stránky zakládá i Účtárna a připisuje je sama
  // (přes svůj webhook) – starý webhook AiSedlacku je nesmí připsat podruhé.
  it.each([
    [
      'client_reference_id (id požadavku v Účtárně)',
      { client_reference_id: '0b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c11', metadata: {} },
    ],
    [
      'metadata.payment_request',
      {
        metadata: { payment_request: '0b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c11', client: 'aisedlacek' },
      },
    ],
    [
      'obojí i s userId v metadatech',
      {
        client_reference_id: '0b6f6c1e-58a5-4a59-9a55-3a0a2f1f7c11',
        metadata: { payment_request: 'x', userId: 'user-1' },
      },
    ],
  ])('ignores a Checkout session created by Účtárna: %s', async (_name, overrides) => {
    mockConstructEvent.mockReturnValue(completedSession(overrides));

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('does not credit a session in another currency', async () => {
    mockConstructEvent.mockReturnValue(completedSession({ currency: 'eur' }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('does not credit an unpaid session', async () => {
    mockConstructEvent.mockReturnValue(completedSession({ payment_status: 'unpaid' }));

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ['missing userId', { metadata: {} }],
    ['zero amount', { amount_total: 0 }],
    ['missing amount', { amount_total: null }],
  ])('does not credit a session with %s', async (_name, overrides) => {
    mockConstructEvent.mockReturnValue(completedSession(overrides));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('rejects an invalid signature with 400 and credits nothing', async () => {
    mockConstructEvent.mockImplementation(() => {
      throw new Error('No signatures found matching the expected signature');
    });

    const res = await POST(request());

    expect(res.status).toBe(400);
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('rejects a request without signature with 400', async () => {
    const res = await POST(request(null));

    expect(res.status).toBe(400);
    expect(mockConstructEvent).not.toHaveBeenCalled();
  });

  it.each(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'])(
    'returns 503 instead of throwing when %s is not set',
    async (name) => {
      vi.stubEnv(name, '');
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const res = await POST(request());

      expect(res.status).toBe(503);
      expect(mockStripeCtor).not.toHaveBeenCalled();
      expect(mockCreateTransaction).not.toHaveBeenCalled();
    },
  );

  it('logs a refund with the charge id and leaves the credit alone', async () => {
    mockConstructEvent.mockReturnValue({
      type: 'charge.refunded',
      data: { object: { id: 'ch_1', payment_intent: 'pi_1', amount_refunded: 50_000 } },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[stripe-webhook]'),
      expect.objectContaining({ chargeId: 'ch_1', paymentIntent: 'pi_1' }),
    );
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });

  it('logs a dispute with the charge id and leaves the credit alone', async () => {
    mockConstructEvent.mockReturnValue({
      type: 'charge.dispute.created',
      data: { object: { id: 'dp_1', charge: 'ch_1', payment_intent: 'pi_1', amount: 50_000 } },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[stripe-webhook]'),
      expect.objectContaining({ disputeId: 'dp_1', chargeId: 'ch_1' }),
    );
    expect(mockCreateTransaction).not.toHaveBeenCalled();
  });
});
