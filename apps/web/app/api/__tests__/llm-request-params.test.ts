import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { CHAT_SYSTEM_PROMPT, LLM_MAX_TOKENS, TEXT_EFFORT, TEXT_MODEL } from '@ai-sedlacek/shared';

// Charakterizační test požadavků, které webové routy posílají do Claude (chat,
// fetch-context včetně metadat na pozadí, extract-metadata): CELÝ objekt
// parametrů předaný SDK, způsob volání (stream × create) a vytvoření klienta.
// Mockuje se až SDK – test musí projít beze změny i po přesunu volání jinam.
// Přesné znění promptů hlídají snapshoty (`prompt-snapshots.test.ts`), tady jde
// o všechno ostatní: model, limity, effort, tvar a pořadí zpráv a bloků, a že
// se neposílá nic navíc (temperature, thinking, system, request options).

const sdk = vi.hoisted(() => ({
  constructed: [] as unknown[][],
  stream: [] as unknown[][],
  create: [] as unknown[][],
  betaStream: [] as unknown[][],
}));

const mockCollectionFindUnique = vi.fn();
const mockDocumentFindUnique = vi.fn();
const mockStorageRead = vi.fn();
const mockSafeFetch = vi.fn();

vi.mock('@/lib/infrastructure/db', () => {
  const prisma = {
    collection: {
      findUnique: (...args: unknown[]) => mockCollectionFindUnique(...args),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    collectionVersion: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({}),
    },
    document: { findUnique: (...args: unknown[]) => mockDocumentFindUnique(...args) },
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
  InsufficientCreditError: class extends Error {},
  // Průchozí rezervace: jen zavolá model a spočítá položky vyúčtování
  runBilledCall: async (
    _reserve: unknown,
    call: () => Promise<unknown>,
    usage: (result: unknown) => unknown,
  ) => {
    const result = await call();
    usage(result);
    return { result, billing: { ok: true } };
  },
  reserveCredits: async (p: { userId: string; amount: number; referenceId: string }) => ({
    ok: true,
    hold: { id: 'hold-1', ...p },
  }),
  releaseCreditHold: async () => true,
  settleCreditHold: async () => ({ charged: 0, uncovered: 0, transactions: [] }),
}));

vi.mock('@/lib/infrastructure/safe-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/infrastructure/safe-fetch')>()),
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

vi.mock('@/lib/adapters/storage', () => ({
  getStorage: () => ({ read: (...args: unknown[]) => mockStorageRead(...args) }),
  storageKeyFromImageUrl: (url: string) => url.replace(/^\/uploads\//, ''),
}));

vi.mock('@ai-sedlacek/ocr', () => ({
  prepareImage: async () => ({ buffer: Buffer.from('prepared'), mediaType: 'image/png' }),
}));

vi.mock('@/lib/infrastructure/sharp-limit', () => ({
  withSharpLimit: (fn: () => Promise<unknown>) => fn(),
}));

const RESPONSE = {
  model: 'claude-test',
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: '{"title":"Kronika"}' }],
  usage: { input_tokens: 100, output_tokens: 50 },
};

vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/sdk')>();
  return {
    default: class {
      static APIError = actual.default.APIError;
      constructor(...args: unknown[]) {
        sdk.constructed.push(args);
      }
      messages = {
        create: async (...args: unknown[]) => {
          sdk.create.push(args);
          return RESPONSE;
        },
        stream: (...args: unknown[]) => {
          sdk.stream.push(args);
          return {
            currentMessage: undefined,
            on() {
              return this;
            },
            abort() {},
            finalMessage: async () => RESPONSE,
          };
        },
      };
      beta = {
        messages: {
          stream: (...args: unknown[]) => {
            sdk.betaStream.push(args);
            throw new Error('webové routy nesmí použít beta endpoint');
          },
        },
      };
    },
  };
});

import { POST as fetchContext } from '@/app/api/collections/[id]/fetch-context/route';
import { POST as extractMetadata } from '@/app/api/collections/[id]/extract-metadata/route';
import { POST as chat } from '@/app/api/documents/[id]/chat/route';

function post(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'x-locale': 'cs' },
  });
}

function setCollection(context: string): void {
  mockCollectionFindUnique.mockResolvedValue({
    id: 'col-1',
    userId: 'user-1',
    name: 'Kronika',
    context,
    contextLanguage: 'cs',
    contextUrls: [],
  });
}

/** Nestreamovaný textový požadavek: jen tyto klíče v tomto pořadí, jedna zpráva s textem. */
function expectTextRequest(call: unknown[], maxTokens: number): void {
  // Jediný argument – žádné request options (hlavičky, timeout, signal)
  expect(call).toHaveLength(1);
  const request = call[0] as Record<string, unknown>;
  expect(request).toStrictEqual({
    model: TEXT_MODEL,
    max_tokens: maxTokens,
    output_config: { effort: TEXT_EFFORT },
    messages: [{ role: 'user', content: expect.any(String) }],
  });
  expect(Object.keys(request)).toEqual(['model', 'max_tokens', 'output_config', 'messages']);
  expect(Object.keys((request.messages as object[])[0]!)).toEqual(['role', 'content']);
}

beforeEach(() => {
  vi.clearAllMocks();
  sdk.constructed.length = 0;
  sdk.stream.length = 0;
  sdk.create.length = 0;
  sdk.betaStream.length = 0;
  mockStorageRead.mockResolvedValue(Buffer.from('img'));
  mockSafeFetch.mockImplementation(
    async () =>
      new Response(`<html><body><p>${'Rukopis z 15. století. '.repeat(5)}</p></body></html>`, {
        status: 200,
      }),
  );
});

describe('POST /api/collections/[id]/fetch-context – požadavky do SDK', () => {
  const ctx = { params: Promise.resolve({ id: 'col-1' }) };
  const url = 'http://localhost/api/collections/col-1/fetch-context';

  async function run(body: unknown): Promise<void> {
    const res = await fetchContext(post(url, body), ctx);
    expect(res.status).toBe(200);
    // Druhé volání = metadata z uloženého kontextu (běží na pozadí)
    await vi.waitFor(() => expect(sdk.create).toHaveLength(2));
  }

  it.each([
    ['text, svazek bez kontextu', '', { text: 'Kronika města, rukopis z 15. století.' }],
    ['text, sloučení s kontextem', '# Původní', { text: 'Provenience: Zlatá Koruna.' }],
    ['URL, svazek bez kontextu', '', { url: 'https://katalog.example.org/rukopis/42' }],
    ['URL, sloučení s kontextem', '# Původní', { url: 'https://katalog.example.org/rukopis/42' }],
  ])('%s: create(kontext) a create(metadata), každé se svým limitem', async (_n, context, body) => {
    setCollection(context);

    await run(body);

    expectTextRequest(sdk.create[0]!, LLM_MAX_TOKENS.fetchContext);
    expectTextRequest(sdk.create[1]!, LLM_MAX_TOKENS.contextMetadata);
    expect(sdk.stream).toHaveLength(0);
    expect(sdk.betaStream).toHaveLength(0);
    // Jeden klient pro obě volání, výchozí konstruktor (timeout a retry SDK)
    expect(sdk.constructed).toEqual([[]]);
  });
});

describe('POST /api/collections/[id]/extract-metadata – požadavek do SDK', () => {
  it('jedno create s limitem metadat, bez systému a request options', async () => {
    setCollection('# Kronika města\n\nRukopis z 15. století.');

    const res = await extractMetadata(
      post('http://localhost/api/collections/col-1/extract-metadata', {}),
      { params: Promise.resolve({ id: 'col-1' }) },
    );

    expect(res.status).toBe(200);
    expect(sdk.create).toHaveLength(1);
    expectTextRequest(sdk.create[0]!, LLM_MAX_TOKENS.contextMetadata);
    expect(sdk.stream).toHaveLength(0);
    expect(sdk.betaStream).toHaveLength(0);
    expect(sdk.constructed).toEqual([[]]);
  });
});

describe('POST /api/documents/[id]/chat – požadavek do SDK', () => {
  const ctx = { params: Promise.resolve({ id: 'doc-1' }) };
  const TOP_LEVEL_KEYS = ['model', 'max_tokens', 'output_config', 'system', 'messages'];

  async function send(messages: { role: string; content: string }[]): Promise<unknown[]> {
    const res = await chat(post('http://localhost/api/documents/doc-1/chat', { messages }), ctx);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    while (!(await reader.read()).done) {
      // jen dočíst SSE, ať požadavek doběhne celý
    }
    expect(sdk.stream).toHaveLength(1);
    expect(sdk.create).toHaveLength(0);
    expect(sdk.betaStream).toHaveLength(0);
    // Jeden klient na request, výchozí konstruktor (timeout a retry SDK)
    expect(sdk.constructed).toEqual([[]]);
    return sdk.stream[0]!;
  }

  beforeEach(() => {
    mockDocumentFindUnique.mockResolvedValue({
      id: 'doc-1',
      transcription: 'Ich bekenne',
      context: 'Kontext',
      translations: [{ language: 'cs', text: 'Vyznávám' }],
      glossary: [],
      page: {
        imageUrl: '/uploads/scan.jpg',
        mimeType: 'image/jpeg',
        userId: 'user-1',
        collectionId: 'col-1',
      },
    });
  });

  it('s obrázkem a historií: stream, obrázek → stav dokumentu → první zpráva, pak historie', async () => {
    const call = await send([
      { role: 'user', content: 'Co tu stojí?' },
      { role: 'assistant', content: 'Vyznání.' },
      { role: 'user', content: 'A dál?' },
    ]);

    // Jediný argument – žádné request options (hlavičky, timeout, signal)
    expect(call).toHaveLength(1);
    const request = call[0] as Record<string, unknown>;
    expect(request).toStrictEqual({
      model: TEXT_MODEL,
      max_tokens: LLM_MAX_TOKENS.chat,
      output_config: { effort: TEXT_EFFORT },
      system: CHAT_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: Buffer.from('prepared').toString('base64'),
              },
            },
            { type: 'text', text: expect.any(String) },
            { type: 'text', text: 'Co tu stojí?' },
          ],
        },
        { role: 'assistant', content: 'Vyznání.' },
        { role: 'user', content: 'A dál?' },
      ],
    });
    expect(Object.keys(request)).toEqual(TOP_LEVEL_KEYS);
    expect(typeof request.system).toBe('string');
  });

  it('bez obrázku: první zpráva jen ze dvou textových bloků', async () => {
    mockStorageRead.mockRejectedValue(new Error('ENOENT'));

    const call = await send([{ role: 'user', content: 'Co tu stojí?' }]);

    expect(call).toHaveLength(1);
    const request = call[0] as Record<string, unknown>;
    expect(request).toStrictEqual({
      model: TEXT_MODEL,
      max_tokens: LLM_MAX_TOKENS.chat,
      output_config: { effort: TEXT_EFFORT },
      system: CHAT_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: expect.any(String) },
            { type: 'text', text: 'Co tu stojí?' },
          ],
        },
      ],
    });
    expect(Object.keys(request)).toEqual(TOP_LEVEL_KEYS);
  });
});
