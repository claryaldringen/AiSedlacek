import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  OCR_EFFORT,
  OCR_MODEL,
  buildPreviousContextBlock,
  ocrBatchSystemPrompt,
  ocrImageIndexLabel,
  ocrSystemPrompt,
} from '@ai-sedlacek/shared';

// Charakterizační test požadavku OCR: CELÝ objekt parametrů předaný SDK (model,
// max_tokens, effort, beta příznak a serverový fallback, system, tvar a pořadí
// bloků zprávy), způsob volání a vytvoření klienta. Musí projít beze změny i po
// přesunu vytváření klienta a hlídání streamu. Znění promptů hlídají snapshoty.

const sdk = vi.hoisted(() => ({
  constructed: [] as unknown[][],
  betaStream: [] as unknown[][],
  stream: [] as unknown[][],
  create: [] as unknown[][],
  prepareImage: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    constructor(...args: unknown[]) {
      sdk.constructed.push(args);
    }
    beta = {
      messages: {
        stream: (...args: unknown[]) => {
          sdk.betaStream.push(args);
          return {
            currentMessage: undefined,
            on() {
              return this;
            },
            abort() {},
            finalMessage: async () => ({
              id: 'msg_1',
              model: 'claude-test',
              stop_reason: 'end_turn',
              stop_details: null,
              usage: { input_tokens: 10, output_tokens: 5 },
              content: [{ type: 'text', text: PAGE_JSON }],
            }),
          };
        },
      },
    };
    messages = {
      stream: (...args: unknown[]) => {
        sdk.stream.push(args);
        throw new Error('OCR nesmí použít nebeta messages.stream');
      },
      create: (...args: unknown[]) => {
        sdk.create.push(args);
        throw new Error('OCR nesmí použít messages.create');
      },
    };
  },
}));

vi.mock('../prepare-image', () => ({ prepareImage: sdk.prepareImage }));

import { processWithClaude, processWithClaudeBatch } from '../process';

const PAGE_JSON = JSON.stringify({
  imageIndex: 0,
  transcription: 't',
  detectedLanguage: 'la',
  translation: 'p',
  translationLanguage: 'cs',
  context: 'k',
  glossary: [],
});

const TOP_LEVEL_KEYS = [
  'model',
  'max_tokens',
  'output_config',
  'betas',
  'fallbacks',
  'system',
  'messages',
];

function image(prepared: string, mediaType: string): unknown {
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: mediaType,
      data: Buffer.from(prepared).toString('base64'),
    },
  };
}

/** Jediný požadavek testu; ověří i způsob volání. */
function sentRequest(): Record<string, unknown> {
  expect(sdk.betaStream).toHaveLength(1);
  // Jediný argument – žádné request options (hlavičky, timeout, signal)
  expect(sdk.betaStream[0]).toHaveLength(1);
  expect(sdk.stream).toHaveLength(0);
  expect(sdk.create).toHaveLength(0);
  return sdk.betaStream[0]![0] as Record<string, unknown>;
}

beforeEach(() => {
  sdk.constructed.length = 0;
  sdk.betaStream.length = 0;
  sdk.stream.length = 0;
  sdk.create.length = 0;
  sdk.prepareImage.mockReset();
  sdk.prepareImage.mockImplementation(async (buffer: Buffer) => ({
    buffer: Buffer.from(`prepared-${buffer.toString()}`),
    mediaType: buffer.toString() === 'b' ? 'image/png' : 'image/jpeg',
  }));
});

describe('processWithClaude – požadavek odeslaný do SDK', () => {
  it('jedna stránka bez předchozího kontextu', async () => {
    await processWithClaude(Buffer.from('a'), 'Přepiš text.');

    const request = sentRequest();
    expect(request).toStrictEqual({
      model: OCR_MODEL,
      max_tokens: 16_000 + 8_000,
      output_config: { effort: OCR_EFFORT },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: ocrSystemPrompt('transcribe+translate'),
      messages: [
        {
          role: 'user',
          content: [image('prepared-a', 'image/jpeg'), { type: 'text', text: 'Přepiš text.' }],
        },
      ],
    });
    expect(Object.keys(request)).toEqual(TOP_LEVEL_KEYS);
    expect(typeof request.system).toBe('string');
  });

  it('s předchozím kontextem, režim translate: blok kontextu mezi obrázkem a pokynem', async () => {
    await processWithClaude(
      Buffer.from('b'),
      'Přelož text.',
      undefined,
      undefined,
      'Minulá strana.',
      'translate',
      'en',
    );

    const request = sentRequest();
    expect(request).toStrictEqual({
      model: OCR_MODEL,
      max_tokens: 16_000 + 8_000,
      output_config: { effort: OCR_EFFORT },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: ocrSystemPrompt('translate'),
      messages: [
        {
          role: 'user',
          content: [
            image('prepared-b', 'image/png'),
            { type: 'text', text: buildPreviousContextBlock('en', 'Minulá strana.') },
            { type: 'text', text: 'Přelož text.' },
          ],
        },
      ],
    });
    expect(Object.keys(request)).toEqual(TOP_LEVEL_KEYS);
  });
});

describe('processWithClaudeBatch – požadavek odeslaný do SDK', () => {
  const pages = [
    { buffer: Buffer.from('a'), pageId: 'p1', index: 0 },
    { buffer: Buffer.from('b'), pageId: 'p2', index: 1 },
    { buffer: Buffer.from('c'), pageId: 'p3', index: 2 },
  ];

  it('dávka bez voleb: popisek před každým obrázkem, pokyn na konci', async () => {
    await processWithClaudeBatch(pages, 'Přepiš stránky.');

    const request = sentRequest();
    expect(request).toStrictEqual({
      model: OCR_MODEL,
      max_tokens: 16_000 + 3 * 8_000,
      output_config: { effort: OCR_EFFORT },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: ocrBatchSystemPrompt(undefined),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: ocrImageIndexLabel(0) },
            image('prepared-a', 'image/jpeg'),
            { type: 'text', text: ocrImageIndexLabel(1) },
            image('prepared-b', 'image/png'),
            { type: 'text', text: ocrImageIndexLabel(2) },
            image('prepared-c', 'image/jpeg'),
            { type: 'text', text: 'Přepiš stránky.' },
          ],
        },
      ],
    });
    expect(Object.keys(request)).toEqual(TOP_LEVEL_KEYS);
    expect(typeof request.system).toBe('string');
  });

  it('dávka s předchozím kontextem, režim translate', async () => {
    await processWithClaudeBatch(pages.slice(0, 1), 'Přelož.', {
      previousContext: 'Minulá strana.',
      mode: 'translate',
      language: 'de',
    });

    const request = sentRequest();
    expect(request).toStrictEqual({
      model: OCR_MODEL,
      max_tokens: 16_000 + 8_000,
      output_config: { effort: OCR_EFFORT },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: ocrBatchSystemPrompt('translate'),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: ocrImageIndexLabel(0) },
            image('prepared-a', 'image/jpeg'),
            { type: 'text', text: buildPreviousContextBlock('de', 'Minulá strana.') },
            { type: 'text', text: 'Přelož.' },
          ],
        },
      ],
    });
    expect(Object.keys(request)).toEqual(TOP_LEVEL_KEYS);
  });
});

describe('klient OCR', () => {
  it('výchozí konstruktor bez voleb, nový pro každé volání', async () => {
    await processWithClaude(Buffer.from('a'), 'Přepiš text.');
    await processWithClaudeBatch([{ buffer: Buffer.from('a'), pageId: 'p1', index: 0 }], 'Přepiš.');

    // Bez voleb = výchozí timeout a retry SDK, klíč z prostředí
    expect(sdk.constructed).toEqual([[], []]);
  });
});
