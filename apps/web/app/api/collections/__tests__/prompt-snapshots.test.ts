import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// Charakterizační test promptů kontextu svazku volaných z webu (fetch-context,
// extract-metadata): přesné znění zpráv odeslaných do API pro reprezentativní
// vstupy. Text promptu se nesmí změnit bez měření kvality a ceny – snapshot se
// aktualizuje jen při vědomé změně promptu, nikdy kvůli refaktoru.

const mockCollectionFindUnique = vi.fn();
const mockCollectionUpdateMany = vi.fn();
const mockCreate = vi.fn();
const mockSafeFetch = vi.fn();

vi.mock('@/lib/infrastructure/db', () => {
  const prisma = {
    collection: {
      findUnique: (...args: unknown[]) => mockCollectionFindUnique(...args),
      update: vi.fn().mockResolvedValue({}),
      updateMany: (...args: unknown[]) => mockCollectionUpdateMany(...args),
    },
    collectionVersion: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({}),
    },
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
  // Průchozí rezervace: jen zavolá model
  runBilledCall: async (_reserve: unknown, call: () => Promise<unknown>) => ({
    result: await call(),
    billing: { ok: true },
  }),
}));

vi.mock('@/lib/infrastructure/safe-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/infrastructure/safe-fetch')>()),
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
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

import { POST as fetchContext } from '@/app/api/collections/[id]/fetch-context/route';
import { POST as extractMetadata } from '@/app/api/collections/[id]/extract-metadata/route';

const ctx = { params: Promise.resolve({ id: 'col-1' }) };

/** Co šlo do modelu při jednotlivých voláních: systémový prompt a zprávy. */
function sentPrompts(): unknown[] {
  return mockCreate.mock.calls.map(([params]) => {
    const { system, messages } = params as { system?: unknown; messages: unknown };
    return { ...(system === undefined ? {} : { system }), messages };
  });
}

function setCollection(context: string, contextLanguage: string | null = 'cs'): void {
  mockCollectionFindUnique.mockResolvedValue({
    id: 'col-1',
    userId: 'user-1',
    name: 'Kronika',
    context,
    contextLanguage,
    contextUrls: [],
  });
}

/** Jazyk, pod kterým se kontext uložil (`Collection.contextLanguage`). */
function savedContextLanguage(): unknown {
  expect(mockCollectionUpdateMany).toHaveBeenCalledTimes(1);
  const [{ data }] = mockCollectionUpdateMany.mock.calls[0] as [{ data: Record<string, unknown> }];
  return data.contextLanguage;
}

const GENERATED_CONTEXT = '# Kronika města\n\n| Pole | Hodnota |\n| --- | --- |\n| Datace | 1348 |';

const CATALOG_HTML = `<html><head><title>Katalog</title><style>body { color: red; }</style>
<script>window.analytics = "<b>ne</b>";</script></head>
<body><nav>Domů | Sbírky</nav>
<h1>Kronika  města</h1>
<p>Rukopis z <em>15. století</em>,   signatura XVII A 1.</p>
</body></html>`;

beforeEach(() => {
  vi.clearAllMocks();
  mockCollectionUpdateMany.mockResolvedValue({ count: 1 });
  // První volání = kontext, druhé = metadata z uloženého kontextu (na pozadí)
  mockCreate.mockResolvedValue({
    model: 'claude-test',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: GENERATED_CONTEXT }],
    usage: { input_tokens: 100, output_tokens: 50 },
  });
  mockSafeFetch.mockImplementation(async () => new Response(CATALOG_HTML, { status: 200 }));
});

describe('prompty POST /api/collections/[id]/fetch-context – přesné znění', () => {
  function request(body: unknown, headers: Record<string, string>): NextRequest {
    return new NextRequest('http://localhost/api/collections/col-1/fetch-context', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  }

  /** Tělo poslední odpovědi routy. */
  let lastResponse: Record<string, unknown> = {};

  /** Počká i na extrakci metadat spuštěnou na pozadí (druhé volání modelu). */
  async function run(
    body: unknown,
    headers: Record<string, string> = { 'x-locale': 'cs' },
  ): Promise<unknown[]> {
    const res = await fetchContext(request(body, headers), ctx);
    expect(res.status).toBe(200);
    lastResponse = (await res.json()) as Record<string, unknown>;
    await vi.waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    return sentPrompts();
  }

  it('text od uživatele, svazek bez kontextu (+ extrakce metadat)', async () => {
    setCollection('');
    expect(
      await run({ text: '  Kronika města, rukopis z 15. století.\nSignatura XVII A 1.  ' }),
    ).toMatchSnapshot();
  });

  it('text od uživatele, svazek s kontextem (sloučení)', async () => {
    setCollection('# Původní kontext\n\nSepsáno ručně.');
    expect(
      (await run({ text: 'Nově zjištěná provenience: klášter Zlatá Koruna.' }))[0],
    ).toMatchSnapshot();
  });

  it('URL, svazek bez kontextu', async () => {
    setCollection('   ');
    expect((await run({ url: 'https://katalog.example.org/rukopis/42' }))[0]).toMatchSnapshot();
  });

  it('URL s mezerami okolo, svazek s kontextem (sloučení)', async () => {
    setCollection('# Původní kontext\n\nSepsáno ručně.');
    expect((await run({ url: '  https://katalog.example.org/rukopis/42 ' }))[0]).toMatchSnapshot();
  });

  it('URL s mezerami okolo, svazek bez kontextu – do promptu jde ořezaná URL (ta, která se stahuje)', async () => {
    setCollection('');
    const [spaced] = await run({ url: '  https://katalog.example.org/rukopis/42 \n' });
    expect(mockSafeFetch.mock.calls[0]![0]).toBe('https://katalog.example.org/rukopis/42');
    expect((spaced as { messages: { content: string }[] }).messages[0]!.content).toContain(
      '\n\nURL: https://katalog.example.org/rukopis/42\n\nText stránky:\n',
    );
    mockCreate.mockClear();
    mockCollectionUpdateMany.mockClear();
    const [plain] = await run({ url: 'https://katalog.example.org/rukopis/42' });
    expect(spaced).toEqual(plain);
  });

  it('URL s textem delším než 30 000 znaků – zkrácení', async () => {
    setCollection('');
    mockSafeFetch.mockImplementation(
      async () => new Response(`<p>${'slovo '.repeat(6000)}</p>`, { status: 200 }),
    );
    const [first] = (await run({ url: 'https://katalog.example.org/dlouhy' })) as {
      messages: { content: string }[];
    }[];
    const content = first!.messages[0]!.content;
    expect({
      length: content.length,
      head: content.slice(0, 700),
      tail: content.slice(-40),
    }).toMatchSnapshot();
  });

  // Kontext v jazyce rozhraní uživatele: pro češtinu výše je znění beze změny,
  // pro ostatní jazyky přibývá výslovný pokyn k jazyku výstupu a tentýž jazyk
  // se uloží jako contextLanguage.
  describe('jazyk rozhraní jiný než čeština', () => {
    it('text od uživatele, svazek bez kontextu, X-Locale en', async () => {
      setCollection('');
      const sent = await run(
        { text: 'Town chronicle, 15th-century manuscript.' },
        { 'x-locale': 'en' },
      );
      expect(sent[0]).toMatchSnapshot();
      // Metadata z anglického kontextu: anglická varianta zadání
      expect(sent[1]).toMatchSnapshot('metadata');
      expect(savedContextLanguage()).toBe('en');
      // Klient podle jazyka z odpovědi pozná, že kontext už je v jazyce rozhraní
      expect(lastResponse.contextLanguage).toBe('en');
    });

    it('URL, svazek bez kontextu, Accept-Language de-DE (bez X-Locale)', async () => {
      setCollection('');
      expect(
        (
          await run(
            { url: 'https://katalog.example.org/rukopis/42' },
            { 'accept-language': 'de-DE,de;q=0.9' },
          )
        )[0],
      ).toMatchSnapshot();
      expect(savedContextLanguage()).toBe('de');
    });

    it('sloučení: český kontext, X-Locale en → výstup anglicky', async () => {
      setCollection('# Původní kontext\n\nSepsáno ručně.', 'cs');
      expect(
        (
          await run({ text: 'Newly found provenance: Zlatá Koruna abbey.' }, { 'x-locale': 'en' })
        )[0],
      ).toMatchSnapshot();
      expect(savedContextLanguage()).toBe('en');
    });

    it('sloučení: anglický kontext, X-Locale cs → výstup česky', async () => {
      setCollection('# Original context\n\nWritten by hand.', 'en');
      expect(
        (await run({ text: 'Nově zjištěná provenience: klášter Zlatá Koruna.' }))[0],
      ).toMatchSnapshot();
      expect(savedContextLanguage()).toBe('cs');
    });

    it('sloučení: kontext bez určeného jazyka, X-Locale cs → znění jako dosud', async () => {
      setCollection('# Původní kontext\n\nSepsáno ručně.', null);
      const [first] = await run({ text: 'Nově zjištěná provenience: klášter Zlatá Koruna.' });
      setCollection('# Původní kontext\n\nSepsáno ručně.', 'cs');
      mockCreate.mockClear();
      mockCollectionUpdateMany.mockClear();
      const [second] = await run({ text: 'Nově zjištěná provenience: klášter Zlatá Koruna.' });
      expect(first).toEqual(second);
    });

    it.each([
      ['X-Locale pl (mimo seznam)', { 'x-locale': 'pl' }],
      ['bez hlaviček', {} as Record<string, string>],
    ])('%s → česky, znění jako pro cs', async (_name, headers) => {
      setCollection('');
      const [other] = await run({ text: 'Kronika města, rukopis z 15. století.' }, headers);
      expect(savedContextLanguage()).toBe('cs');
      mockCreate.mockClear();
      mockCollectionUpdateMany.mockClear();
      const [czech] = await run({ text: 'Kronika města, rukopis z 15. století.' });
      expect(other).toEqual(czech);
    });
  });
});

describe('prompt POST /api/collections/[id]/extract-metadata – přesné znění', () => {
  function request(headers: Record<string, string>): NextRequest {
    return new NextRequest('http://localhost/api/collections/col-1/extract-metadata', {
      method: 'POST',
      headers,
    });
  }

  beforeEach(() => {
    setCollection(GENERATED_CONTEXT);
    mockCreate.mockResolvedValue({
      model: 'claude-test',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"title": "Kronika"}' }],
      usage: { input_tokens: 100, output_tokens: 50 },
    });
  });

  it.each([
    ['X-Locale cs', { 'x-locale': 'cs' }],
    ['X-Locale en', { 'x-locale': 'en' }],
    ['X-Locale de (mimo seznam → česky)', { 'x-locale': 'de' }],
    ['Accept-Language en-US', { 'accept-language': 'en-US,en;q=0.9' }],
    ['bez hlaviček (výchozí čeština)', {} as Record<string, string>],
  ])('%s', async (_name, headers) => {
    const res = await extractMetadata(request(headers), ctx);
    expect(res.status).toBe(200);
    expect(sentPrompts()).toHaveLength(1);
    expect(sentPrompts()).toMatchSnapshot();
  });
});
