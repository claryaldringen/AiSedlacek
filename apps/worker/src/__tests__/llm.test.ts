import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TEXT_EFFORT, TEXT_MODEL } from '@ai-sedlacek/shared';

// Textová volání workeru (retranslace, kontexty, překlad dokumentu) proti API:
// tvar požadavku pro Sonnet 5.6, čtení textu za blokem thinking a ukončení
// streamu, který přestal posílat události.

const mocks = vi.hoisted(() => ({
  stream: vi.fn(),
}));

vi.mock('../lib/anthropic', () => ({
  getAnthropicClient: () => ({ messages: { stream: mocks.stream } }),
}));

import { createMessage, TEXT_STREAM_IDLE_TIMEOUT_MS } from '../lib/llm';

interface FakeStream {
  on: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  finalMessage: () => Promise<unknown>;
  emit: () => void;
}

function fakeStream(final: Promise<unknown>): FakeStream {
  const handlers: Array<() => void> = [];
  let rejectFinal: (err: Error) => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    rejectFinal = reject;
  });
  aborted.catch(() => {});
  return {
    on: vi.fn((event: string, handler: () => void) => {
      if (event === 'streamEvent') handlers.push(handler);
    }),
    abort: vi.fn(() => rejectFinal(new Error('Request was aborted.'))),
    finalMessage: () => Promise.race([final, aborted]),
    emit: () => handlers.forEach((h) => h()),
  };
}

const params = {
  model: TEXT_MODEL,
  maxTokens: 16_000,
  system: 'systém',
  messages: [{ role: 'user' as const, content: 'text' }],
};

describe('createMessage (API)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.LLM_PROVIDER;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('volá streamem bez temperature s explicitním effort a čte text i za blokem thinking', async () => {
    mocks.stream.mockReturnValue(
      fakeStream(
        Promise.resolve({
          model: 'claude-sonnet-5-6',
          stop_reason: 'end_turn',
          content: [
            { type: 'thinking', thinking: '', signature: 'sig' },
            { type: 'text', text: 'Pře' },
            { type: 'text', text: 'klad' },
          ],
          usage: { input_tokens: 120, output_tokens: 340 },
        }),
      ),
    );

    const res = await createMessage(params);

    expect(res).toEqual({
      text: 'Překlad',
      model: 'claude-sonnet-5-6',
      inputTokens: 120,
      outputTokens: 340,
      stopReason: 'end_turn',
    });
    const request = mocks.stream.mock.calls[0]![0];
    expect(request).not.toHaveProperty('temperature');
    expect(request).toMatchObject({
      model: TEXT_MODEL,
      max_tokens: 16_000,
      output_config: { effort: TEXT_EFFORT },
      system: 'systém',
    });
  });

  it('stream bez událostí po limitu ukončí a volání selže', async () => {
    vi.useFakeTimers();
    const stream = fakeStream(new Promise(() => {}));
    mocks.stream.mockReturnValue(stream);

    const result = createMessage(params).catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(TEXT_STREAM_IDLE_TIMEOUT_MS + 1);

    expect(stream.abort).toHaveBeenCalledTimes(1);
    expect(((await result) as Error).message).toMatch(/idle timeout/);
  });

  it('každá událost streamu limit ticha obnoví', async () => {
    vi.useFakeTimers();
    let finish: (value: unknown) => void = () => {};
    const stream = fakeStream(new Promise((resolve) => (finish = resolve)));
    mocks.stream.mockReturnValue(stream);

    const result = createMessage(params);
    await vi.advanceTimersByTimeAsync(TEXT_STREAM_IDLE_TIMEOUT_MS - 1000);
    stream.emit();
    await vi.advanceTimersByTimeAsync(TEXT_STREAM_IDLE_TIMEOUT_MS - 1000);
    expect(stream.abort).not.toHaveBeenCalled();

    finish({
      model: 'claude-sonnet-5-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect((await result).text).toBe('ok');
  });
});
