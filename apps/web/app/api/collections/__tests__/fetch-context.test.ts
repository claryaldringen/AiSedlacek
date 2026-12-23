import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Mocks ────────────────────────────────────────────────

const mockCollectionFindUnique = vi.fn();
const mockCollectionUpdate = vi.fn();
const mockCollectionUpdateMany = vi.fn();
const mockVersionFindFirst = vi.fn();
const mockVersionCreate = vi.fn();
const mockCreate = vi.fn();
const mockCharges = vi.fn();
const mockRunBilledCall = vi.fn();

const { FakeInsufficientCreditError } = vi.hoisted(() => ({
  FakeInsufficientCreditError: class extends Error {
    constructor(
      readonly required: number,
      readonly available: number,
    ) {
      super('insufficient');
    }
  },
}));

vi.mock('@/lib/infrastructure/db', () => {
  const prisma = {
    collection: {
      findUnique: (...args: unknown[]) => mockCollectionFindUnique(...args),
      update: (...args: unknown[]) => mockCollectionUpdate(...args),
      updateMany: (...args: unknown[]) => mockCollectionUpdateMany(...args),
    },
    collectionVersion: {
      findFirst: (...args: unknown[]) => mockVersionFindFirst(...args),
      create: (...args: unknown[]) => mockVersionCreate(...args),
    },
    // Kontext se ukládá v transakci (writeCollectionContext) – klientem je mock prismy
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});

vi.mock('@/lib/infrastructure/auth-utils', () => ({
  getAuthenticatedUserId: vi.fn().mockResolvedValue({ userId: 'user-1' }),
}));

vi.mock('@/lib/infrastructure/billing', () => ({
  checkBalance: vi.fn().mockResolvedValue({
    balance: 1_000_000,
    reserved: 0,
    available: 1_000_000,
    required: 1,
    sufficient: true,
  }),
  InsufficientCreditError: FakeInsufficientCreditError,
  runBilledCall: (...args: unknown[]) => mockRunBilledCall(...args),
}));

vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/sdk')>();
  return {
    default: class {
      static APIError = actual.default.APIError;
      messages = { create: (...args: unknown[]) => mockCreate(...args) };
    },
  };
});

import { POST } from '@/app/api/collections/[id]/fetch-context/route';
import { LLM_MAX_TOKENS, TEXT_EFFORT, TEXT_MODEL, reservationCredits } from '@ai-sedlacek/shared';

// ── Helpers ──────────────────────────────────────────────

function makeRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/collections/col-1/fetch-context', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'x-locale': 'cs' },
  });
}

const ctx = { params: Promise.resolve({ id: 'col-1' }) };

function modelResponse(stopReason: string, text: string): unknown {
  return {
    stop_reason: stopReason,
    content: text ? [{ type: 'text', text }] : [],
    usage: { input_tokens: 100, output_tokens: 50 },
  };
}

describe('POST /api/collections/[id]/fetch-context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCollectionFindUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      context: 'Pečlivě sepsaný původní kontext',
      contextLanguage: 'en',
      contextUrls: [],
    });
    mockCollectionUpdate.mockResolvedValue({});
    mockCollectionUpdateMany.mockResolvedValue({ count: 1 });
    mockVersionFindFirst.mockResolvedValue({ version: 2 });
    mockVersionCreate.mockResolvedValue({});
    // Průchozí rezervace: zavolá model a předá vyúčtované položky
    mockRunBilledCall.mockImplementation(
      async (reserve: unknown, call: () => Promise<unknown>, usage: (r: unknown) => unknown[]) => {
        const result = await call();
        mockCharges(reserve, usage(result));
        return { result, billing: { ok: true } };
      },
    );
  });

  it('reports a blocked URL without the resolved address and calls no model', async () => {
    const res = await POST(makeRequest({ url: 'http://169.254.169.254/latest/meta-data' }), ctx);

    expect(res.status).toBe(422);
    const { error } = await res.json();
    expect(error).not.toContain('169.254');
    expect(error).not.toContain('blocked');
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockCollectionUpdateMany).not.toHaveBeenCalled();
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });

  it('keeps the existing context when the model output was truncated', async () => {
    mockCreate.mockResolvedValue(modelResponse('max_tokens', '# Useknutý kontext…'));

    const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

    expect(res.status).toBe(422);
    expect(mockCollectionUpdateMany).not.toHaveBeenCalled();
    expect(mockVersionCreate).not.toHaveBeenCalled();
    // Useknutý výstup se i tak vyúčtuje – spotřeba vznikla
    expect(mockCharges).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', amount: expect.any(Number) }),
      [expect.objectContaining({ inputTokens: 100, outputTokens: 50 })],
    );
  });

  it('returns 402 and keeps the context when free credit cannot cover the reservation', async () => {
    mockRunBilledCall.mockRejectedValue(new FakeInsufficientCreditError(400_000, 1_000));

    const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'insufficient_credit', required: 400_000 });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockCollectionUpdateMany).not.toHaveBeenCalled();
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });

  it('keeps the existing context when the model returned no text', async () => {
    mockCreate.mockResolvedValue(modelResponse('end_turn', ''));

    const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

    expect(res.status).toBe(422);
    expect(mockCollectionUpdateMany).not.toHaveBeenCalled();
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });

  it('saves a complete context', async () => {
    mockCreate.mockResolvedValue(modelResponse('end_turn', '# Kontext\n\nKompletní text'));

    const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

    expect(res.status).toBe(200);
    expect(mockCollectionUpdateMany).toHaveBeenCalledWith({
      where: { id: 'col-1', context: 'Pečlivě sepsaný původní kontext' },
      data: { context: '# Kontext\n\nKompletní text', contextLanguage: 'cs', contextUrls: [] },
    });
    // Tvar požadavku pro Sonnet 5.6: bez temperature, explicitní effort
    const params = mockCreate.mock.calls[0]![0];
    expect(params).not.toHaveProperty('temperature');
    expect(params).toMatchObject({
      model: TEXT_MODEL,
      max_tokens: LLM_MAX_TOKENS.fetchContext,
      output_config: { effort: TEXT_EFFORT },
    });
  });

  it('předchozí kontext uloží do historie verzí se zdrojem ai_import a modelem z odpovědi', async () => {
    mockCreate.mockResolvedValue({
      ...(modelResponse('end_turn', '# Kontext\n\nKompletní text') as object),
      model: 'claude-sonnet-5-6',
    });

    const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

    expect(res.status).toBe(200);
    expect(mockVersionCreate).toHaveBeenCalledTimes(1);
    expect(mockVersionCreate).toHaveBeenCalledWith({
      data: {
        collectionId: 'col-1',
        version: 3,
        content: 'Pečlivě sepsaný původní kontext',
        contextLanguage: 'en',
        contextUrls: [],
        source: 'ai_import',
        model: 'claude-sonnet-5-6',
      },
    });
  });

  it('první kontext svazku (předchozí prázdný) verzi nevytvoří', async () => {
    mockCollectionFindUnique.mockResolvedValue({
      id: 'col-1',
      userId: 'user-1',
      context: '',
      contextLanguage: null,
      contextUrls: [],
    });
    mockCreate.mockResolvedValue(modelResponse('end_turn', '# Kontext'));

    const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

    expect(res.status).toBe(200);
    expect(mockCollectionUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockVersionCreate).not.toHaveBeenCalled();
  });

  // Druhé volání (metadata z uloženého kontextu, na pozadí) – také s rezervací
  describe('metadata z nového kontextu', () => {
    it('rezervuje s limitem contextMetadata a vyúčtuje s modelem z odpovědi a svazkem', async () => {
      mockCreate
        .mockResolvedValueOnce({
          ...(modelResponse('end_turn', '# Kontext') as object),
          model: 'claude-sonnet-4-6',
        })
        .mockResolvedValueOnce({
          model: 'claude-sonnet-4-6-20261001',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"title": "Kronika"}' }],
          usage: { input_tokens: 300, output_tokens: 40 },
        });

      const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);
      expect(res.status).toBe(200);

      await vi.waitFor(() => expect(mockCharges).toHaveBeenCalledTimes(2));
      const [reserve, charges] = mockCharges.mock.calls[1]!;
      expect(reserve).toMatchObject({
        userId: 'user-1',
        referenceId: expect.stringMatching(/^fetch-context-metadata:col-1:/),
      });
      expect(reserve.amount).toBeGreaterThanOrEqual(
        reservationCredits([TEXT_MODEL], 0, LLM_MAX_TOKENS.contextMetadata),
      );
      expect(mockCreate.mock.calls[1]![0]).toMatchObject({
        max_tokens: LLM_MAX_TOKENS.contextMetadata,
      });
      expect(charges).toEqual([
        expect.objectContaining({
          referenceId: reserve.referenceId,
          model: 'claude-sonnet-4-6-20261001',
          inputTokens: 300,
          outputTokens: 40,
          collectionId: 'col-1',
        }),
      ]);
      await vi.waitFor(() =>
        expect(mockCollectionUpdate).toHaveBeenCalledWith({
          where: { id: 'col-1' },
          data: expect.objectContaining({ title: 'Kronika' }),
        }),
      );
    });

    it.each(['refusal', 'max_tokens'])(
      'stop_reason %s u metadat: vyúčtuje, zaloguje bez obsahu a do svazku nic nezapíše',
      async (stopReason) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockCreate
          .mockResolvedValueOnce(modelResponse('end_turn', '# Kontext'))
          .mockResolvedValueOnce({
            model: 'claude-sonnet-4-6-20261001',
            stop_reason: stopReason,
            content: [{ type: 'text', text: '{"title": "Kroni"}' }],
            usage: { input_tokens: 300, output_tokens: 40 },
          });

        const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

        // Kontext se uložil, routa uspěla – metadata jsou best-effort
        expect(res.status).toBe(200);
        await vi.waitFor(() => expect(mockCharges).toHaveBeenCalledTimes(2));
        expect(mockCharges.mock.calls[1]![1]).toEqual([
          expect.objectContaining({ inputTokens: 300, outputTokens: 40, collectionId: 'col-1' }),
        ]);
        await vi.waitFor(() =>
          expect(JSON.stringify(warn.mock.calls)).toContain(`stop_reason=${stopReason}`),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain('Kroni');
        expect(mockCollectionUpdate).not.toHaveBeenCalled();
        warn.mockRestore();
      },
    );

    it('bez kreditu na metadata se uložený kontext nemění a metadata se přeskočí', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mockCreate.mockResolvedValueOnce(modelResponse('end_turn', '# Kontext'));
      mockRunBilledCall
        .mockImplementationOnce(
          async (
            reserve: unknown,
            call: () => Promise<unknown>,
            usage: (r: unknown) => unknown[],
          ) => {
            const result = await call();
            mockCharges(reserve, usage(result));
            return { result, billing: { ok: true } };
          },
        )
        .mockRejectedValueOnce(new FakeInsufficientCreditError(20_000, 0));

      const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

      expect(res.status).toBe(200);
      await vi.waitFor(() => expect(mockRunBilledCall).toHaveBeenCalledTimes(2));
      // Jen jedno volání modelu (kontext) a jen jeden zápis do svazku (kontext)
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCollectionUpdateMany).toHaveBeenCalledTimes(1);
      // …zápis metadat (collection.update) neproběhl
      expect(mockCollectionUpdate).not.toHaveBeenCalled();
    });
  });

  it('chyba Claude API: klient dostane lokalizovanou hlášku bez textu SDK', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Anthropic = (await import('@anthropic-ai/sdk')).default;
    mockCreate.mockRejectedValue(
      new Anthropic.APIError(
        529,
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
        '529 {"type":"error","error":{"type":"overloaded_error"}}',
        new Headers(),
      ),
    );

    const res = await POST(makeRequest({ text: 'Text z katalogu knihovny' }), ctx);

    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Služba AI vrátila chybu (529) – zkuste to prosím znovu.');
    expect(body.error).not.toContain('overloaded_error');
  });
});
