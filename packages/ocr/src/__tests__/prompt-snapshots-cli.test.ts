import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// Charakterizační test promptů OCR v režimu `LLM_PROVIDER=claude-cli` (jen vývoj):
// přesné znění systémového promptu a zadání, které dostane příkaz `claude`.

const written = vi.hoisted(() => [] as { path: string; content: string }[]);

vi.mock('fs/promises', () => ({
  writeFile: vi.fn(async (path: string, content: string | Buffer) => {
    written.push({ path, content: typeof content === 'string' ? content : '<binary>' });
  }),
  unlink: vi.fn(async () => undefined),
}));
vi.mock('os', () => ({ tmpdir: () => '/tmp' }));
let uuid = 0;
vi.mock('crypto', () => ({ randomUUID: () => `uuid-${++uuid}` }));
vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            structured_output: {
              transcription: 't',
              detectedLanguage: 'la',
              translation: 'p',
              translationLanguage: 'cs',
              context: 'k',
              glossary: [],
            },
          }),
        ),
      );
      child.emit('close', 0);
    });
    return child;
  }),
}));

import { processWithClaudeCli, processWithClaudeBatchCli } from '../process-cli.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const USER_CS =
  'Přepiš text z tohoto rukopisu. Překlad, kontext a glosář napiš česky (translationLanguage: "cs").';
// Režim `translate`: pokyn k překladu, ne k přepisu (ocrUserPrompt(…, 'translate'))
const USER_TRANSLATE_DE =
  'Translate the text in this image. Write the translation, the context and the glossary in German (translationLanguage: "de").';
const PREVIOUS = '[Stránka 1]\nIn nomine Domini';
// Pro jiný cílový jazyk než češtinu worker popisuje stránky anglicky (buildPreviousPagesContext)
const PREVIOUS_EN = '[Page 1]\nIn nomine Domini';

/** Textové soubory předané CLI (systémový prompt a zadání), v pořadí zápisu. */
function sentToCli(): { path: string; content: string }[] {
  return written.filter((f) => f.content !== '<binary>');
}

beforeEach(() => {
  written.length = 0;
  uuid = 0;
});

describe('prompty OCR přes claude CLI – přesné znění', () => {
  it('jedna stránka, přepis + překlad, bez kontextu', async () => {
    await processWithClaudeCli(JPEG, USER_CS);
    expect(sentToCli()).toMatchSnapshot();
  });

  it('jedna stránka, režim translate, kontext předchozích stránek, němčina', async () => {
    await processWithClaudeCli(
      JPEG,
      USER_TRANSLATE_DE,
      undefined,
      undefined,
      PREVIOUS_EN,
      'translate',
      'de',
    );
    expect(sentToCli()).toMatchSnapshot();
  });

  it('dávka 2 stránek, kontext předchozích stránek, čeština', async () => {
    await processWithClaudeBatchCli(
      [
        { buffer: JPEG, pageId: 'p0', index: 0 },
        { buffer: JPEG, pageId: 'p1', index: 1 },
      ],
      USER_CS,
      { previousContext: PREVIOUS, language: 'cs' },
    );
    expect(sentToCli()).toMatchSnapshot();
  });

  it('dávka 1 stránky, režim translate, bez kontextu', async () => {
    await processWithClaudeBatchCli([{ buffer: JPEG, pageId: 'p0', index: 0 }], USER_TRANSLATE_DE, {
      mode: 'translate',
    });
    expect(sentToCli()).toMatchSnapshot();
  });
});
