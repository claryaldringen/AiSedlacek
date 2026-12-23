import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TEXT_EFFORT, TEXT_MODEL } from '@ai-sedlacek/shared';

// Charakterizační test požadavku textových volání workeru (retranslace,
// kontexty, překlad dokumentu, oprava kontextů): CELÝ objekt parametrů předaný
// SDK, způsob volání (stream × create) a vytvoření klienta. Mockuje se až SDK,
// ne vlastní moduly – test proto musí projít beze změny i po přesunu volání
// jinam. Text promptů hlídají snapshoty (`prompt-snapshots.test.ts`).

const sdk = vi.hoisted(() => ({
  constructed: [] as unknown[][],
  stream: [] as unknown[][],
  create: [] as unknown[][],
  betaStream: [] as unknown[][],
}));

vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/sdk')>();
  return {
    default: class {
      static APIError = actual.default.APIError;
      constructor(...args: unknown[]) {
        sdk.constructed.push(args);
      }
      messages = {
        stream: (...args: unknown[]) => {
          sdk.stream.push(args);
          return {
            currentMessage: undefined,
            on() {
              return this;
            },
            abort() {},
            finalMessage: async () => ({
              model: 'claude-test',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'ok' }],
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
          };
        },
        create: (...args: unknown[]) => {
          sdk.create.push(args);
          throw new Error('textová volání workeru nesmí použít messages.create');
        },
      };
      beta = {
        messages: {
          stream: (...args: unknown[]) => {
            sdk.betaStream.push(args);
            throw new Error('textová volání workeru nesmí použít beta endpoint');
          },
        },
      };
    },
  };
});

async function loadCreateMessage(): Promise<typeof import('../lib/llm').createMessage> {
  // Čerstvý modul – sdílený klient workeru vzniká až při prvním volání
  vi.resetModules();
  return (await import('../lib/llm')).createMessage;
}

beforeEach(() => {
  delete process.env.LLM_PROVIDER;
  sdk.constructed.length = 0;
  sdk.stream.length = 0;
  sdk.create.length = 0;
  sdk.betaStream.length = 0;
});

describe('createMessage (API) – požadavek odeslaný do SDK', () => {
  it('se systémovým promptem: messages.stream s přesně těmito parametry', async () => {
    const createMessage = await loadCreateMessage();
    const messages = [
      { role: 'user' as const, content: 'první' },
      { role: 'assistant' as const, content: 'odpověď' },
      { role: 'user' as const, content: 'druhá' },
    ];

    await createMessage({ model: TEXT_MODEL, maxTokens: 12_345, system: 'systém', messages });

    expect(sdk.stream).toHaveLength(1);
    // Jediný argument – žádné request options (hlavičky, timeout, signal)
    expect(sdk.stream[0]).toHaveLength(1);
    const request = sdk.stream[0]![0] as Record<string, unknown>;
    expect(request).toStrictEqual({
      model: TEXT_MODEL,
      max_tokens: 12_345,
      output_config: { effort: TEXT_EFFORT },
      system: 'systém',
      messages,
    });
    expect(Object.keys(request)).toEqual([
      'model',
      'max_tokens',
      'output_config',
      'system',
      'messages',
    ]);
    expect(sdk.create).toHaveLength(0);
    expect(sdk.betaStream).toHaveLength(0);
  });

  it('bez systémového promptu (chybí i prázdný řetězec): klíč system se neposílá', async () => {
    const createMessage = await loadCreateMessage();
    const messages = [{ role: 'user' as const, content: 'text' }];

    await createMessage({ model: TEXT_MODEL, maxTokens: 4096, messages });
    await createMessage({ model: TEXT_MODEL, maxTokens: 4096, system: '', messages });

    expect(sdk.stream).toHaveLength(2);
    for (const call of sdk.stream) {
      expect(call).toHaveLength(1);
      const request = call[0] as Record<string, unknown>;
      expect(request).toStrictEqual({
        model: TEXT_MODEL,
        max_tokens: 4096,
        output_config: { effort: TEXT_EFFORT },
        messages,
      });
      expect(Object.keys(request)).toEqual(['model', 'max_tokens', 'output_config', 'messages']);
    }
  });

  it('model a limit bere od volajícího beze změny', async () => {
    const createMessage = await loadCreateMessage();

    await createMessage({
      model: 'claude-jiny-model',
      maxTokens: 32_000,
      messages: [{ role: 'user', content: 'text' }],
    });

    expect(sdk.stream[0]![0]).toStrictEqual({
      model: 'claude-jiny-model',
      max_tokens: 32_000,
      output_config: { effort: TEXT_EFFORT },
      messages: [{ role: 'user', content: 'text' }],
    });
  });

  it('klient: výchozí konstruktor bez voleb, jeden sdílený pro všechna volání', async () => {
    const createMessage = await loadCreateMessage();
    const params = {
      model: TEXT_MODEL,
      maxTokens: 100,
      messages: [{ role: 'user' as const, content: 'text' }],
    };

    expect(sdk.constructed).toHaveLength(0);
    await createMessage(params);
    await createMessage(params);

    // Bez voleb = výchozí timeout a retry SDK, klíč z prostředí
    expect(sdk.constructed).toEqual([[]]);
  });
});
