import { describe, it, expect, vi, beforeEach } from 'vitest';

// Charakterizační test promptů OCR: přesné znění všeho, co jde do API
// (systémový prompt a textové bloky zprávy), pro reprezentativní vstupy.
// Text promptu se nesmí změnit bez měření kvality a ceny – snapshot se
// aktualizuje jen při vědomé změně promptu, nikdy kvůli refaktoru.

vi.mock('sharp', () => ({
  default: vi.fn().mockImplementation(() => ({
    metadata: vi.fn().mockResolvedValue({ format: 'jpeg' }),
    rotate: vi.fn().mockReturnThis(),
    resize: vi.fn().mockReturnThis(),
    flatten: vi.fn().mockReturnThis(),
    jpeg: vi.fn().mockReturnThis(),
    toBuffer: vi.fn().mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff])),
  })),
}));

const mockStreamOn = vi.fn();
const mockStreamFinalMessage = vi.fn();
const mockMessagesStream = vi.fn();

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      beta: { messages: { stream: (...args: unknown[]) => mockMessagesStream(...args) } },
    };
  }),
}));

import {
  processWithClaude,
  processWithClaudeBatch,
  previousContextPrefix,
  SYSTEM_PROMPT,
} from '../index.js';

const PAGE = {
  transcription: 't',
  detectedLanguage: 'la',
  translation: 'p',
  translationLanguage: 'cs',
  context: 'k',
  glossary: [],
};

function setupStream(pageCount: number): void {
  const output = Array.from({ length: pageCount }, (_, i) =>
    JSON.stringify({ imageIndex: i, ...PAGE }),
  ).join('\n');
  mockStreamOn.mockImplementation(() => ({
    on: mockStreamOn,
    finalMessage: mockStreamFinalMessage,
  }));
  mockStreamFinalMessage.mockResolvedValue({
    id: 'msg_test',
    model: 'claude-test',
    usage: { input_tokens: 1, output_tokens: 1 },
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: output }],
  });
  mockMessagesStream.mockReturnValue({ on: mockStreamOn, finalMessage: mockStreamFinalMessage });
}

interface SentRequest {
  system: unknown;
  messages: { role: string; content: { type: string; text?: string }[] }[];
}

/** Co odešlo do API: systémový prompt a obsah zpráv (obrázky jen jako značka). */
function sentPrompt(): { system: unknown; messages: { role: string; content: string[] }[] } {
  expect(mockMessagesStream).toHaveBeenCalledTimes(1);
  const params = mockMessagesStream.mock.calls[0]![0] as SentRequest;
  return {
    system: params.system,
    messages: params.messages.map((m) => ({
      role: m.role,
      content: m.content.map((block) => (block.type === 'text' ? block.text! : `<${block.type}>`)),
    })),
  };
}

function images(count: number): { buffer: Buffer; pageId: string; index: number }[] {
  return Array.from({ length: count }, (_, i) => ({
    buffer: Buffer.from('img'),
    pageId: `p${i}`,
    index: i,
  }));
}

const USER_CS =
  'Přepiš text z tohoto rukopisu. Překlad, kontext a glosář napiš česky (translationLanguage: "cs").';
const USER_DE =
  'Transcribe the text from this manuscript. Write the translation, the context and the glossary in German (translationLanguage: "de").';
// Režim `translate`: pokyn k překladu, ne k přepisu (ocrUserPrompt(…, 'translate'))
const USER_TRANSLATE_DE =
  'Translate the text in this image. Write the translation, the context and the glossary in German (translationLanguage: "de").';
const USER_CS_WITH_COLLECTION = `Kontext díla (použij pro lepší porozumění dokumentu):\n# Kronika\n\nRukopis z 15. století.\n\n---\n\n${USER_CS}`;
const PREVIOUS = '[Stránka 1]\nIn nomine Domini\n\n---\n\n[Stránka 2]\namen.';
// Pro jiný cílový jazyk než češtinu worker popisuje stránky anglicky (buildPreviousPagesContext)
const PREVIOUS_EN = '[Page 1]\nIn nomine Domini\n\n---\n\n[Page 2]\namen.';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('prompty OCR – přesné znění odeslané do API', () => {
  it('systémový prompt OCR (export SYSTEM_PROMPT)', () => {
    expect(SYSTEM_PROMPT).toMatchSnapshot();
  });

  it('uvození kontextu předchozích stránek podle jazyka', () => {
    expect(
      ['cs', undefined, 'en', 'de', 'fr', 'la', 'pl'].map((l) => [l, previousContextPrefix(l)]),
    ).toMatchSnapshot();
  });

  describe('dávka (processWithClaudeBatch)', () => {
    it('1 stránka, přepis + překlad, bez kontextu', async () => {
      setupStream(1);
      await processWithClaudeBatch(images(1), USER_CS);
      expect(sentPrompt()).toMatchSnapshot();
    });

    it('3 stránky, kontext svazku i předchozích stránek, čeština', async () => {
      setupStream(3);
      await processWithClaudeBatch(images(3), USER_CS_WITH_COLLECTION, {
        previousContext: PREVIOUS,
        mode: 'transcribe+translate',
        language: 'cs',
      });
      expect(sentPrompt()).toMatchSnapshot();
    });

    it('2 stránky, kontext předchozích stránek, němčina', async () => {
      setupStream(2);
      await processWithClaudeBatch(images(2), USER_DE, {
        previousContext: PREVIOUS_EN,
        language: 'de',
      });
      expect(sentPrompt()).toMatchSnapshot();
    });

    it('kontext předchozích stránek bez určeného jazyka', async () => {
      setupStream(1);
      await processWithClaudeBatch(images(1), USER_CS, { previousContext: PREVIOUS });
      expect(sentPrompt()).toMatchSnapshot();
    });

    it('režim translate, 2 stránky', async () => {
      setupStream(2);
      await processWithClaudeBatch(images(2), USER_TRANSLATE_DE, {
        mode: 'translate',
        language: 'de',
      });
      expect(sentPrompt()).toMatchSnapshot();
    });

    it('11 stránek – popisky imageIndex', async () => {
      setupStream(11);
      await processWithClaudeBatch(images(11), USER_CS);
      expect(sentPrompt().messages[0]!.content.filter((c) => c !== '<image>')).toMatchSnapshot();
    });
  });

  describe('jedna stránka (processWithClaude)', () => {
    it('přepis + překlad, bez kontextu', async () => {
      setupStream(1);
      await processWithClaude(Buffer.from('img'), USER_CS);
      expect(sentPrompt()).toMatchSnapshot();
    });

    it('přepis + překlad, kontext předchozích stránek, čeština', async () => {
      setupStream(1);
      await processWithClaude(
        Buffer.from('img'),
        USER_CS_WITH_COLLECTION,
        undefined,
        undefined,
        PREVIOUS,
        'transcribe+translate',
        'cs',
      );
      expect(sentPrompt()).toMatchSnapshot();
    });

    it('režim translate, kontext předchozích stránek, němčina', async () => {
      setupStream(1);
      await processWithClaude(
        Buffer.from('img'),
        USER_TRANSLATE_DE,
        undefined,
        undefined,
        PREVIOUS_EN,
        'translate',
        'de',
      );
      expect(sentPrompt()).toMatchSnapshot();
    });
  });
});
