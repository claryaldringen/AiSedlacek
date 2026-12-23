import { describe, it, expect, vi, afterEach } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import {
  LlmStreamInterruptedError,
  createTextMessage,
  estimatePartialOutputTokens,
  messageText,
  openTextStream,
  streamTextMessage,
  type TextRequest,
} from '../claude';

// Sdílená textová volání proti SKUTEČNÉMU SDK (ne proti ručnímu fake streamu):
// síť nahrazuje vlastní `fetch`, který vrací SSE. Ověřuje, co opravdu odejde
// po drátě, a chování SDK, na které se kód spoléhá – snapshot po chybě
// uprostřed streamu, zrušení volajícím, limit ticha.

const encoder = new TextEncoder();

function sse(event: Record<string, unknown>): Uint8Array {
  return encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
}

const MESSAGE_START = {
  type: 'message_start',
  message: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-odpovidajici',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 250, output_tokens: 1 },
  },
};
const THINKING_BLOCK = [
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
  { type: 'content_block_stop', index: 0 },
];
/** Textový blok následuje za blokem thinking (index 1). */
const TEXT_START = {
  type: 'content_block_start',
  index: 1,
  content_block: { type: 'text', text: '' },
};
const textDelta = (text: string): Record<string, unknown> => ({
  type: 'content_block_delta',
  index: 1,
  delta: { type: 'text_delta', text },
});
/** Začátek odpovědi až po první textový blok. */
const PREAMBLE = [MESSAGE_START, ...THINKING_BLOCK, TEXT_START];
const MESSAGE_END = [
  { type: 'content_block_stop', index: 1 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 40 },
  },
  { type: 'message_stop' },
];

interface FakeApi {
  client: Anthropic;
  requests: { url: string; headers: Headers; body: Record<string, unknown> }[];
  /** Pošle události do právě otevřeného streamu. */
  push(...events: Record<string, unknown>[]): void;
  /** Řádně ukončí spojení. */
  end(): void;
  /** Spojení spadne (reset). */
  fail(err: Error): void;
}

function fakeApi(json?: Record<string, unknown>): FakeApi {
  const requests: FakeApi['requests'] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const client = new Anthropic({
    apiKey: 'test-key',
    maxRetries: 0,
    fetch: async (url, init) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      if (json) {
        return new Response(JSON.stringify(json), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      // Skutečný fetch po zrušení requestu ukončí čtení těla chybou
      init?.signal?.addEventListener('abort', () => {
        try {
          controller?.error(new DOMException('This operation was aborted', 'AbortError'));
        } catch {
          // stream už skončil
        }
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return {
    client,
    requests,
    push: (...events) => events.forEach((event) => controller!.enqueue(sse(event))),
    end: () => controller!.close(),
    fail: (err) => controller!.error(err),
  };
}

const REQUEST: TextRequest = {
  model: 'claude-pozadovany',
  maxTokens: 500,
  effort: 'medium',
  system: 'systém',
  messages: [{ role: 'user', content: 'otázka' }],
};

/** Počká, až SDK zpracuje dosud odeslané události. */
async function untilRequested(api: FakeApi): Promise<void> {
  await vi.waitFor(() => expect(api.requests).toHaveLength(1), { interval: 2 });
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('messageText', () => {
  it('spojí jen bloky text, thinking a ostatní přeskočí', () => {
    expect(
      messageText({
        content: [
          { type: 'thinking' },
          { type: 'text', text: 'Pře' },
          { type: 'tool_use' },
          { type: 'text', text: 'klad' },
        ],
      }),
    ).toBe('Překlad');
    expect(messageText({ content: [] })).toBe('');
  });
});

describe('estimatePartialOutputTokens', () => {
  it('vyšší z počítadla API a odhadu ze znaků, nejvýš limit volání', () => {
    const base = { charsPerToken: 3, maxTokens: 100 };
    expect(
      estimatePartialOutputTokens({ ...base, reportedOutputTokens: 1, generatedChars: 90 }),
    ).toBe(30);
    expect(
      estimatePartialOutputTokens({ ...base, reportedOutputTokens: 45, generatedChars: 90 }),
    ).toBe(45);
    expect(
      estimatePartialOutputTokens({ ...base, reportedOutputTokens: 1, generatedChars: 91 }),
    ).toBe(31);
    expect(
      estimatePartialOutputTokens({ ...base, reportedOutputTokens: 1, generatedChars: 9000 }),
    ).toBe(100);
  });
});

describe('createTextMessage – nestreamované volání', () => {
  it('po drátě jde přesně požadavek bez stream, temperature a thinking; text jen z bloků text', async () => {
    const api = fakeApi({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-odpovidajici',
      stop_reason: 'max_tokens',
      stop_sequence: null,
      content: [
        { type: 'thinking', thinking: '', signature: 'sig' },
        { type: 'text', text: 'Kon' },
        { type: 'text', text: 'text' },
      ],
      usage: { input_tokens: 120, output_tokens: 34 },
    });

    const response = await createTextMessage(api.client, { ...REQUEST, system: undefined });

    expect(response).toEqual({
      text: 'Kontext',
      // Model z odpovědi, ne požadovaný – podle něj se účtuje
      model: 'claude-odpovidajici',
      inputTokens: 120,
      outputTokens: 34,
      // Useknutý výstup se nezamlčí – vyhodnotí ho volající
      stopReason: 'max_tokens',
    });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]!.url).toMatch(/\/v1\/messages$/);
    expect(api.requests[0]!.headers.get('anthropic-beta')).toBeNull();
    expect(api.requests[0]!.body).toStrictEqual({
      model: 'claude-pozadovany',
      max_tokens: 500,
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: 'otázka' }],
    });
  });
});

describe('openTextStream – streamované volání', () => {
  it('po drátě jde požadavek se stream: true; text průběžně, hotová zpráva s modelem a spotřebou z API', async () => {
    const api = fakeApi();
    const deltas: string[] = [];

    const stream = openTextStream(api.client, REQUEST, {
      logTag: '[test]',
      onText: (text) => deltas.push(text),
    });
    await untilRequested(api);
    api.push(...PREAMBLE, textDelta('Ah'), textDelta('oj'));
    api.push(...MESSAGE_END);
    api.end();
    const message = await stream.finalMessage;

    expect(deltas).toEqual(['Ah', 'oj']);
    expect(messageText(message)).toBe('Ahoj');
    expect(message.model).toBe('claude-odpovidajici');
    expect(message.stop_reason).toBe('end_turn');
    expect(message.usage).toMatchObject({ input_tokens: 250, output_tokens: 40 });
    expect(api.requests[0]!.url).toMatch(/\/v1\/messages$/);
    expect(api.requests[0]!.headers.get('anthropic-beta')).toBeNull();
    expect(api.requests[0]!.body).toStrictEqual({
      model: 'claude-pozadovany',
      max_tokens: 500,
      output_config: { effort: 'medium' },
      system: 'systém',
      messages: [{ role: 'user', content: 'otázka' }],
      stream: true,
    });
  });

  it('streamTextMessage vrátí celou odpověď ve tvaru pro volající', async () => {
    const api = fakeApi();

    const pending = streamTextMessage(api.client, REQUEST, { logTag: '[test]' });
    await untilRequested(api);
    api.push(...PREAMBLE, textDelta('Ahoj'), ...MESSAGE_END);
    api.end();

    expect(await pending).toEqual({
      text: 'Ahoj',
      model: 'claude-odpovidajici',
      inputTokens: 250,
      outputTokens: 40,
      stopReason: 'end_turn',
    });
  });

  it('spojení spadne po message_start: chyba nese spotřebu ze snapshotu a původní chybu', async () => {
    const api = fakeApi();

    const stream = openTextStream(api.client, REQUEST, { logTag: '[test]' });
    await untilRequested(api);
    api.push(...PREAMBLE, textDelta('x'.repeat(90)));
    await new Promise((resolve) => setTimeout(resolve, 0));
    api.fail(new Error('Connection reset'));
    const err = await stream.finalMessage.catch((e: unknown) => e);

    expect(err).toBeInstanceOf(LlmStreamInterruptedError);
    const interrupted = err as LlmStreamInterruptedError;
    expect(interrupted.name).toBe('LlmStreamInterruptedError');
    expect(interrupted.message).toBe('Volání LLM přerušeno – stream skončil chybou');
    // 90 znaků textu / 3 = 30 tokenů (počítadlo API zůstalo na 1 z message_start)
    expect(interrupted.partial).toEqual({
      model: 'claude-odpovidajici',
      inputTokens: 250,
      outputTokens: 30,
    });
    expect(interrupted.cause).toBeInstanceOf(Error);
  });

  it('spojení skončí bez message_stop: spotřeba se vezme z posledního snapshotu', async () => {
    const api = fakeApi();

    const stream = openTextStream(api.client, REQUEST, { logTag: '[test]' });
    await untilRequested(api);
    api.push(...PREAMBLE, textDelta('x'.repeat(30)));
    api.end();
    const err = await stream.finalMessage.catch((e: unknown) => e);

    expect(err).toBeInstanceOf(LlmStreamInterruptedError);
    expect((err as LlmStreamInterruptedError).partial).toEqual({
      model: 'claude-odpovidajici',
      inputTokens: 250,
      outputTokens: 10,
    });
  });

  it('chyba před message_start: původní chyba beze změny, žádná spotřeba', async () => {
    const api = fakeApi();

    const stream = openTextStream(api.client, REQUEST, { logTag: '[test]' });
    await untilRequested(api);
    api.fail(new Error('Connection reset'));
    const err = await stream.finalMessage.catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(LlmStreamInterruptedError);
    expect(err).toBeInstanceOf(Error);
  });

  it('zrušení volajícím (chat): výstup se odhadne z textu předaného do onText, nejvýš limit volání', async () => {
    const api = fakeApi();
    let sent = 0;

    const stream = openTextStream(
      api.client,
      { ...REQUEST, maxTokens: 20 },
      { logTag: '[test]', partialOutputFrom: 'stream', onText: (text) => (sent += text.length) },
    );
    await untilRequested(api);
    api.push(...PREAMBLE, textDelta('x'.repeat(45)));
    await vi.waitFor(() => expect(sent).toBe(45));
    stream.abort();
    const first = await stream.finalMessage.catch((e: unknown) => e);

    expect(first).toBeInstanceOf(LlmStreamInterruptedError);
    // 45 znaků / 3 = 15 tokenů
    expect((first as LlmStreamInterruptedError).partial).toEqual({
      model: 'claude-odpovidajici',
      inputTokens: 250,
      outputTokens: 15,
    });
    expect((first as LlmStreamInterruptedError).cause).toBeInstanceOf(Anthropic.APIUserAbortError);

    const second = fakeApi();
    const capped = openTextStream(
      second.client,
      { ...REQUEST, maxTokens: 20 },
      { logTag: '[test]', partialOutputFrom: 'stream', onText: (text) => (sent += text.length) },
    );
    await untilRequested(second);
    second.push(...PREAMBLE, textDelta('x'.repeat(900)));
    await vi.waitFor(() => expect(sent).toBe(945));
    capped.abort();
    const err = await capped.finalMessage.catch((e: unknown) => e);
    expect((err as LlmStreamInterruptedError).partial.outputTokens).toBe(20);
  });

  it('limit ticha: stream bez událostí se ukončí a spotřeba se vyúčtuje; bez limitu se nehlídá', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const api = fakeApi();

    const stream = openTextStream(api.client, REQUEST, { logTag: '[test]', idleTimeoutMs: 100 });
    await untilRequested(api);
    api.push(...PREAMBLE, textDelta('x'.repeat(9)));
    const err = await stream.finalMessage.catch((e: unknown) => e);

    expect(err).toBeInstanceOf(LlmStreamInterruptedError);
    expect((err as Error).message).toBe('Volání LLM přerušeno – stream bez události 0.1 s');
    expect((err as LlmStreamInterruptedError).partial.outputTokens).toBe(3);
    expect(warn).toHaveBeenCalledWith('[test] Stream bez události 0.1 s – ukončuji spojení');

    // Bez idleTimeoutMs (chat) stream čeká dál a doběhne
    const second = fakeApi();
    const patient = openTextStream(second.client, REQUEST, { logTag: '[test]' });
    await untilRequested(second);
    second.push(...PREAMBLE, textDelta('ok'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    second.push(...MESSAGE_END);
    second.end();
    expect(messageText(await patient.finalMessage)).toBe('ok');
  });
});
