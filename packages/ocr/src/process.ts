import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaFallbackBlock,
  BetaFallbackMessageIterationUsage,
  BetaMessage,
  BetaMessageIterationUsage,
  BetaMessageParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import {
  BATCH_OCR_INSTRUCTION,
  TRANSLATE_ONLY_SYSTEM_PROMPT,
  OCR_EFFORT,
  OCR_MODEL,
  MAX_IMAGE_INPUT_TOKENS,
  estimateInputTokens,
  reservationCredits,
} from '@ai-sedlacek/shared';
import { parseOcrJson, parseOcrJsonBatchChecked } from './parse';
import { prepareImage } from './prepare-image';
import type { ImageMediaType, ProcessingMode, StructuredOcrResult } from './types';

export const SYSTEM_PROMPT = `You are an expert in paleography and historical manuscripts. Transcribe the text from this manuscript. Use your knowledge of historical orthography to disambiguate unclear characters (e.g. long ſ looks like f — always transcribe it as s). Then translate the transcribed text fully into the modern standard form of the language the user writes in. Do not summarize — translate the complete text. Preserve all references and citations. Use square brackets to clarify archaic terms or add context a modern reader would need. Then add a brief contextual explanation and a glossary. Respond in the user's language.

IMPORTANT: Return your response as valid JSON with this exact structure:
{
  "transcription": "the transcribed original text in markdown (use headings, bold for initials etc.). Rejoin words broken by line-end hyphens (e.g. 'prá-\\nvem' → 'právem'). Use paragraph breaks, not line-for-line breaks from the source layout.",
  "detectedLanguage": "ISO language code of the original, e.g. cs-old, de-old, la",
  "translation": "full translation in markdown (preserve structure and headings, use paragraph breaks, not line-for-line breaks)",
  "translationLanguage": "ISO code of translation language, e.g. cs, en, de",
  "context": "page-specific context only: identify biblical quotes, literary references, named persons, places, or events mentioned on THIS page. Do NOT repeat general information about the work (author, date, genre) — that is already known from the collection context. Focus on what helps the reader understand this specific page.",
  "glossary": [
    {"term": "term", "definition": "definition"}
  ]
}

Use \\n for newlines inside JSON strings. Return ONLY the JSON object, no markdown fences, no extra text.`;

/**
 * Rezerva výstupních tokenů na jednu stránku dávky. Hustá stránka (přepis, překlad,
 * kontext, glosář) má typicky 2 500–3 500 tokenů; 8 000 pokryje i výjimečně dlouhé
 * stránky. Platí se jen skutečně vygenerované tokeny, štědrý limit nic nestojí.
 */
export const BATCH_OUTPUT_TOKENS_PER_PAGE = 8_000;

/**
 * Rezerva na thinking. Opus 5.5 uvažuje vždy (adaptive) a thinking se počítá do
 * `max_tokens`, i když se jeho text nevrací – bez rezervy by se odpověď ořízla.
 */
export const THINKING_TOKENS_RESERVE = 16_000;

/**
 * Strop `max_tokens` dávky. Opus 5.5 umí až 128k výstupních tokenů (jen se
 * streamingem, který používáme). Dávka má podle `createBatches` ve workeru
 * max. ~6 stránek (16k + 6 × 8k = 64k) – výstup nad 96k by spíš znamenal
 * zacyklení modelu než legitimní obsah.
 */
export const BATCH_MAX_OUTPUT_TOKENS = 96_000;

/** `max_tokens` odvozený od skutečného počtu stránek v dávce (LLM-2) + rezerva na thinking. */
export function batchMaxTokens(pageCount: number): number {
  return Math.min(
    BATCH_MAX_OUTPUT_TOKENS,
    THINKING_TOKENS_RESERVE + BATCH_OUTPUT_TOKENS_PER_PAGE * Math.max(1, pageCount),
  );
}

/**
 * Jak dlouho smí OCR stream mlčet (žádný event), než se spojení ukončí. SDK má
 * `timeout` jen na příchod hlaviček odpovědi; spojení, které uprostřed
 * generování tiše zamrzne, by jinak drželo job (a jeho rezervaci kreditu)
 * donekonečna. Štědrá hodnota: při thinkingu bez vraceného textu mohou být mezi
 * eventy delší pauzy (ping se jako event nepočítá).
 */
export const OCR_STREAM_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Uvozovací věta kontextu předchozích stránek. Česky jen pro český (a neurčený)
 * cílový jazyk – český text v požadavku by jinak model sváděl k českému
 * překladu i u `de`/`fr`/`la`.
 */
export function previousContextPrefix(language: string | undefined): string {
  return language === undefined || language === 'cs'
    ? 'Kontext z předchozích stránek rukopisu:'
    : 'Context from previous pages of the manuscript:';
}

/** Systémový prompt OCR dávky podle režimu. */
function batchSystemPrompt(mode: ProcessingMode | undefined): string {
  return (
    (mode === 'translate' ? TRANSLATE_ONLY_SYSTEM_PROMPT : SYSTEM_PROMPT) +
    '\n\n' +
    BATCH_OCR_INSTRUCTION
  );
}

/**
 * Kredity, které se rezervují před OCR dávkou (BIL-1) – horní odhad ceny volání:
 *
 * - vstup: strop tokenů na obrázek × počet stránek + systémový prompt + text
 *   požadavku (kontext svazku a předchozích stránek), dvakrát – odmítnutý pokus
 *   serverového fallbacku se účtuje zvlášť a může zaplatit vstup ještě jednou;
 * - výstup: celý `max_tokens` dávky (včetně rezervy na thinking);
 * - sazba primárního modelu (OCR_MODEL). Dražší serverový fallback
 *   (Opus 5 / 4.8) nastává jen při odmítnutí – rezervovat jeho sazbou by
 *   o čtvrtinu zvedlo rezervaci každé dávky. Vzácný přesah nad rezervaci pokryje
 *   volný kredit, jinak ho nese provozovatel; kredit nejde do minusu
 *   (rozhodnutí 2026-11-14).
 *
 * Po volání se účtuje skutečná spotřeba a zbytek rezervace se vrací.
 */
export function ocrBatchReservationCredits(
  pageCount: number,
  promptText: string,
  mode?: ProcessingMode,
): number {
  const pages = Math.max(1, pageCount);
  const inputTokens =
    pages * (MAX_IMAGE_INPUT_TOKENS + estimateInputTokens('imageIndex 00:')) +
    estimateInputTokens(batchSystemPrompt(mode)) +
    estimateInputTokens(promptText);
  return reservationCredits([OCR_MODEL], 2 * inputTokens, batchMaxTokens(pages));
}

/** Spotřeba jednoho odmítnutého pokusu volání (model, který ho skutečně zpracoval). */
export interface OcrAttemptUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /**
   * Kategorie odmítnutí (`bio`, `cyber`, …; `null` = bez kategorie). Podle ní se
   * rozhoduje, zda se účtuje odmítnutí před výstupem – viz `isRefusalBilled`.
   */
  category: string | null;
}

/** Model požadavek odmítl (safety klasifikátor) a odmítl ho i fallback model. */
export class OcrRefusalError extends Error {
  constructor(
    readonly category: string | null,
    /**
     * Spotřeba pokusu, jehož odmítnutí API vrátilo (top-level `usage` – poslední
     * pokus řetězce, kategorie ze `stop_details`).
     */
    readonly usage: OcrAttemptUsage,
    /** Dřívější odmítnuté pokusy řetězce fallbacku – viz `declinedAttempts()`. */
    readonly declinedAttempts: OcrAttemptUsage[] = [],
  ) {
    super(
      `Model odmítl stránku zpracovat (bezpečnostní filtr${category ? `: ${category}` : ''}). ` +
        'Zkuste to znovu, případně stránku přepište ručně.',
    );
    this.name = 'OcrRefusalError';
  }
}

/** Spotřeba přerušeného streamu – vstup a dosud vygenerovaný výstup. */
export interface OcrPartialUsage {
  /** Model ze snapshotu streamu (po serverovém fallbacku model, který odpovídal). */
  model: string;
  inputTokens: number;
  /**
   * Max. z počítadla API a odhadu z vygenerovaného textu, nejvýš `max_tokens`
   * volání (viz `partialUsage`).
   */
  outputTokens: number;
}

/**
 * Stream OCR spadl uprostřed generování (chyba API v SSE, např. `overloaded_error`,
 * reset spojení, konec spojení bez `message_stop`) – vstup i dosud vygenerovaný
 * výstup už Anthropic účtuje. Nese spotřebu (`usage`), dosud streamovaný text
 * (`text` – zaplacený výstup se nezahazuje) a původní chybu (`cause`).
 * `processWithClaudeBatch` ji sám zpracuje jako useknutý výstup (kompletní
 * stránky vrátí s příznakem `interrupted`). Bez snapshotu (chyba před prvním
 * eventem) se vyhazuje původní chyba beze změny – žádná spotřeba nevznikla.
 */
export class OcrStreamInterruptedError extends Error {
  constructor(
    cause: unknown,
    readonly usage: OcrPartialUsage,
    /** Text odpovědi streamovaný do přerušení. */
    readonly text: string = '',
    /** Odmítnuté pokusy serverového fallbacku, pokud je snapshot už nese. */
    readonly declinedAttempts: OcrAttemptUsage[] = [],
  ) {
    super(`OCR stream přerušen: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.name = 'OcrStreamInterruptedError';
  }
}

/** Odhad tokenů z vygenerovaných znaků – stejně jako chat (spíš podhodnocuje). */
const CHARS_PER_TOKEN = 4;

/**
 * Spotřeba přerušeného streamu ze snapshotu `currentMessage`: vstup a model
 * z `message_start`, výstup z posledního `message_delta`. Ten během generování
 * nepřichází (počítadlo zůstává na hodnotě z `message_start`), proto se výstup
 * odhadne i z dosud vygenerovaného textu a thinkingu (4 znaky na token) – bere
 * se vyšší z obou. Thinking, jehož text API nevrací, odhad nepokryje – uživatel
 * tak nezaplatí víc, než spotřeboval. Horní mez je `max_tokens` volání: víc
 * model vygenerovat nemohl a odhad po znacích u zacyklených opakování (krátké
 * tokeny) nadhodnocuje.
 */
export function partialUsage(snapshot: BetaMessage, maxTokens: number): OcrPartialUsage {
  const generatedChars = snapshot.content.reduce(
    (n, block) =>
      n +
      (block.type === 'text'
        ? block.text.length
        : block.type === 'thinking'
          ? block.thinking.length
          : 0),
    0,
  );
  return {
    model: respondingModel(snapshot),
    inputTokens: snapshot.usage.input_tokens,
    outputTokens: Math.min(
      maxTokens,
      Math.max(snapshot.usage.output_tokens, Math.ceil(generatedChars / CHARS_PER_TOKEN)),
    ),
  };
}

/**
 * Odmítnuté pokusy serverového fallbacku, které top-level `usage` nepokrývá.
 *
 * Top-level `usage` obsahuje jen pokus, který vrátil zprávu; per-pokus pravdou
 * je `usage.iterations`. Odmítnutý pokus je položka `message` (`model: null`
 * = požadovaný model), pokus fallback modelu, jehož výstup je vrácená zpráva,
 * je `fallback_message`. Vrácenou zprávu vždy vytvoří poslední pokus řetězce –
 * i když odmítnou všechny modely (vrátí se odmítnutí posledního) nebo když se
 * fallback pokus kvůli limitům vůbec neprovede (vrátí se předchozí odmítnutí).
 * OCR nepoužívá serverové nástroje, takže iterace jsou jen pokusy řetězce:
 * všechny položky kromě poslední jsou odmítnuté pokusy, poslední odpovídá
 * top-level `usage`. Platí pro úspěch i pro odmítnutí celého řetězce.
 *
 * Kategorii odmítnutí nese blok `fallback` v `content` (`trigger.category`) –
 * jeden na každý hop, kde model běžel a odmítl, ve stejném pořadí jako iterace.
 */
export function declinedAttempts(message: BetaMessage): OcrAttemptUsage[] {
  const attempts = (message.usage.iterations ?? []).filter(
    (it): it is BetaMessageIterationUsage | BetaFallbackMessageIterationUsage =>
      it.type === 'message' || it.type === 'fallback_message',
  );
  const last = attempts.at(-1);
  if (
    last &&
    (last.input_tokens !== message.usage.input_tokens ||
      last.output_tokens !== message.usage.output_tokens)
  ) {
    // Jen pro diagnostiku – kdyby API přestalo dodržovat popsanou sémantiku.
    console.warn(
      '[Claude] usage.iterations: poslední pokus neodpovídá top-level usage',
      JSON.stringify({ iterations: message.usage.iterations, usage: message.usage }),
    );
  }
  const declined = attempts.slice(0, -1);
  const fallbackBlocks = message.content.filter(
    (block): block is BetaFallbackBlock => block.type === 'fallback',
  );
  if (fallbackBlocks.length !== declined.length) {
    // Bez kategorie se odmítnutí před výstupem neúčtuje (konzervativně vůči uživateli)
    console.warn(
      `[Claude] Počet bloků fallback (${fallbackBlocks.length}) neodpovídá odmítnutým pokusům (${declined.length})`,
    );
  }
  return declined.map((it, i) => ({
    model: it.model ?? OCR_MODEL,
    inputTokens: it.input_tokens,
    outputTokens: it.output_tokens,
    // Veřejná dokumentace blok popisuje jen jako {type, from, to} – `trigger`
    // nemusí přijít (typ pro zpětné posílání ho má jako unknown/null).
    category:
      (fallbackBlocks[i]?.trigger as BetaFallbackBlock['trigger'] | null | undefined)?.category ??
      null,
  }));
}

/**
 * Model, který vytvořil vrácenou zprávu (a kterému patří top-level `usage`).
 * Po serverovém fallbacku uprostřed streamu může `message.model` zůstat na
 * požadovaném modelu (nese ho `message_start`, pozdější události ho nemění),
 * i když zprávu dokončil dražší fallback model – jistým zdrojem je poslední
 * pokus v `usage.iterations`. Bez fallbacku se shoduje s `message.model`.
 */
export function respondingModel(message: BetaMessage): string {
  const last = (message.usage.iterations ?? [])
    .filter(
      (it): it is BetaMessageIterationUsage | BetaFallbackMessageIterationUsage =>
        it.type === 'message' || it.type === 'fallback_message',
    )
    .at(-1);
  return last?.type === 'fallback_message' && last.model ? last.model : message.model;
}

/** Text odpovědi – jen textové bloky (odpověď Opus 5.5 začíná bloky `thinking`). */
function responseText(message: BetaMessage): string {
  return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

/**
 * Streamovaný OCR požadavek na `OCR_MODEL`. Opus 5.5 má thinking vždy zapnutý
 * (řídí se `effort`) a odmítá `temperature`. Při odmítnutí bezpečnostním
 * klasifikátorem (např. středověké herbáře a receptáře mohou narazit na `bio`)
 * API samo zopakuje požadavek na doporučeném fallback modelu – `finalMessage.model`
 * pak nese model, který skutečně odpověděl (podle něj se účtuje top-level usage),
 * a spotřebu odmítnutých pokusů vrací `declinedAttempts` (účtuje je volající).
 */
async function streamOcrRequest(params: {
  system: string;
  messages: BetaMessageParam[];
  maxTokens: number;
  onText: (text: string) => void;
}): Promise<{ message: BetaMessage; text: string; declinedAttempts: OcrAttemptUsage[] }> {
  const client = new Anthropic();
  let streamed = '';
  const stream = client.beta.messages.stream({
    model: OCR_MODEL,
    max_tokens: params.maxTokens,
    output_config: { effort: OCR_EFFORT },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: params.system,
    messages: params.messages,
  });
  stream.on('text', (text) => {
    streamed += text;
    params.onText(text);
  });
  // Poslední snapshot zprávy se drží i mimo stream: když spojení skončí řádně,
  // ale bez `message_stop`, SDK snapshot při ukončení requestu vynuluje
  // (`currentMessage` je pak undefined) a `finalMessage()` odmítne – spotřeba
  // přitom vznikla. SDK snapshot průběžně mutuje, odkaz tak nese poslední stav.
  let lastSnapshot: BetaMessage | undefined;
  // Idle timeout: stream, který déle než OCR_STREAM_IDLE_TIMEOUT_MS nepošle žádný
  // event, se ukončí. `abort()` odmítne `finalMessage()` – zpracuje se níže jako
  // přerušení (spotřeba ze snapshotu se vyúčtuje, kompletní stránky se uloží).
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdleTimer = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      console.warn(
        `[Claude] Stream bez události ${OCR_STREAM_IDLE_TIMEOUT_MS / 1000} s – ukončuji spojení`,
      );
      stream.abort();
    }, OCR_STREAM_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  stream.on('streamEvent', (_event, snapshot) => {
    lastSnapshot = snapshot;
    armIdleTimer();
  });
  armIdleTimer();
  let message: BetaMessage;
  try {
    const final = await stream.finalMessage();
    // Účtování, log i `Document.model` berou model, který zprávu opravdu vytvořil.
    message = { ...final, model: respondingModel(final) };
  } catch (rawErr) {
    const err = idleTimedOut
      ? new Error(`OCR stream idle timeout (${OCR_STREAM_IDLE_TIMEOUT_MS / 1000} s)`, {
          cause: rawErr,
        })
      : rawErr;
    // Chyba uprostřed generování: spotřebu ze snapshotu přibalit k chybě, ať ji
    // volající vyúčtuje. Bez snapshotu (chyba před message_start) nic nevzniklo.
    const snapshot = stream.currentMessage ?? lastSnapshot;
    if (!snapshot) throw err;
    const usage = partialUsage(snapshot, params.maxTokens);
    // Odmítnuté pokusy fallbacku nese snapshot až po message_delta (usage.iterations)
    let declined: OcrAttemptUsage[] = [];
    try {
      declined = declinedAttempts(snapshot);
    } catch (declinedErr) {
      console.error('[Claude] Nelze vyhodnotit odmítnuté pokusy fallbacku:', declinedErr);
    }
    // Surová chyba jen do logu
    console.warn(
      '[Claude] Stream přerušen uprostřed generování:',
      JSON.stringify({
        id: snapshot.id,
        ...usage,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    throw new OcrStreamInterruptedError(err, usage, streamed || responseText(snapshot), declined);
  } finally {
    clearTimeout(idleTimer);
  }
  // Diagnostika fallbacku nesmí zahodit hotový (Anthropicu už zaplacený) výstup.
  let declined: OcrAttemptUsage[] = [];
  try {
    declined = declinedAttempts(message);
  } catch (err) {
    console.error('[Claude] Nelze vyhodnotit odmítnuté pokusy fallbacku:', err);
  }

  if (message.stop_reason === 'refusal') {
    const category = message.stop_details?.category ?? null;
    throw new OcrRefusalError(
      category,
      {
        model: message.model,
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        category,
      },
      declined,
    );
  }
  return { message, text: streamed || responseText(message), declinedAttempts: declined };
}

export async function processWithClaude(
  image: Buffer,
  userPrompt: string,
  onProgress?: (outputTokens: number, estimatedTotal: number) => void,
  estimatedOutputTokens?: number,
  previousContext?: string,
  mode: ProcessingMode = 'transcribe+translate',
  language?: string,
): Promise<{
  result: StructuredOcrResult;
  rawResponse: string;
  processingTimeMs: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Odmítnuté pokusy serverového fallbacku (účtují se zvlášť, viz `declinedAttempts()`). */
  declinedAttempts: OcrAttemptUsage[];
}> {
  const startTime = Date.now();
  const { buffer: imageToSend, mediaType } = await prepareImage(image);

  const estimated = estimatedOutputTokens ?? 1500;
  let streamedLength = 0;

  const {
    message: finalMessage,
    text,
    declinedAttempts: declined,
  } = await streamOcrRequest({
    // Thinking (vždy zapnutý) se počítá do max_tokens – rezerva navíc k odpovědi.
    maxTokens: THINKING_TOKENS_RESERVE + BATCH_OUTPUT_TOKENS_PER_PAGE,
    system: mode === 'translate' ? TRANSLATE_ONLY_SYSTEM_PROMPT : SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: mediaType,
              data: imageToSend.toString('base64'),
            },
          },
          ...(previousContext
            ? [
                {
                  type: 'text' as const,
                  text: `${previousContextPrefix(language)}\n${previousContext}`,
                },
              ]
            : []),
          {
            type: 'text',
            text: userPrompt,
          },
        ],
      },
    ],
    onText: (delta) => {
      streamedLength += delta.length;
      onProgress?.(Math.round(streamedLength / 4), estimated);
    },
  });

  console.log(
    '[Claude] Done:',
    JSON.stringify({
      id: finalMessage.id,
      model: finalMessage.model,
      usage: finalMessage.usage,
      stop_reason: finalMessage.stop_reason,
    }),
  );

  const parsed = parseOcrJson(text);

  return {
    result: parsed,
    rawResponse: text,
    processingTimeMs: Date.now() - startTime,
    model: finalMessage.model,
    inputTokens: finalMessage.usage.input_tokens,
    outputTokens: finalMessage.usage.output_tokens,
    declinedAttempts: declined,
  };
}

export async function processWithClaudeBatch(
  images: { buffer: Buffer; pageId: string; index: number }[],
  userPrompt: string,
  options?: {
    previousContext?: string;
    onProgress?: (outputTokens: number, estimatedTotal: number) => void;
    estimatedOutputTokens?: number;
    mode?: ProcessingMode;
    language?: string;
  },
): Promise<{
  results: { index: number; result: StructuredOcrResult }[];
  rawResponse: string;
  processingTimeMs: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** `stop_reason` odpovědi API (např. `end_turn`, `max_tokens`). */
  stopReason: string | null;
  /** Výstup byl useknut limitem `max_tokens` – chybějící stránky nejsou kompletní. */
  truncated: boolean;
  /**
   * Stream přerušila chyba uprostřed generování (viz `OcrStreamInterruptedError`):
   * `results` jsou jen kompletní stránky z dosud vygenerovaného textu, spotřeba
   * (`model`, tokeny) je ze snapshotu streamu.
   */
  interrupted: boolean;
  /** Proč výstup nešlo jednoznačně přiřadit ke stránkám (pak `results` = []), jinak null. */
  parseProblem: string | null;
  /** Odmítnuté pokusy serverového fallbacku (účtují se zvlášť, viz `declinedAttempts()`). */
  declinedAttempts: OcrAttemptUsage[];
}> {
  const startTime = Date.now();

  // Obrázky se připravují postupně, ne paralelně – sharp dekóduje celý obrázek
  // do paměti a několik velkých skenů najednou zbytečně zvedá špičku (PERF-1).
  const preparedImages: ((typeof images)[number] & { mediaType: ImageMediaType })[] = [];
  for (const img of images) {
    const { buffer, mediaType } = await prepareImage(img.buffer);
    preparedImages.push({ ...img, buffer, mediaType });
  }

  // Build content blocks: images first, then text contexts, then prompt
  const content: Array<
    | { type: 'image'; source: { type: 'base64'; media_type: ImageMediaType; data: string } }
    | { type: 'text'; text: string }
  > = [];

  for (const [i, img] of preparedImages.entries()) {
    // Popisek s indexem před každým obrázkem – model nemusí pořadí odvozovat (LLM-3)
    content.push({ type: 'text', text: `imageIndex ${i}:` });
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mediaType,
        data: img.buffer.toString('base64'),
      },
    });
  }

  if (options?.previousContext) {
    const prefix = previousContextPrefix(options?.language);
    content.push({
      type: 'text',
      text: `${prefix}\n${options.previousContext}`,
    });
  }

  content.push({ type: 'text', text: userPrompt });

  const estimated = options?.estimatedOutputTokens ?? 2500 * images.length;
  let streamedLength = 0;
  const maxTokens = batchMaxTokens(images.length);

  let streamResult: Awaited<ReturnType<typeof streamOcrRequest>>;
  try {
    streamResult = await streamOcrRequest({
      maxTokens,
      system: batchSystemPrompt(options?.mode),
      messages: [{ role: 'user', content }],
      onText: (delta) => {
        streamedLength += delta.length;
        options?.onProgress?.(Math.round(streamedLength / 4), estimated);
      },
    });
  } catch (err) {
    if (!(err instanceof OcrStreamInterruptedError)) throw err;
    // Přerušení uprostřed generování se zpracuje jako useknutí max_tokens:
    // zaplacený výstup se nezahazuje – kompletní stránky z dosud vygenerovaného
    // textu se vrátí, useknutý poslední řádek JSONL parser zahodí.
    const { results, problem } = parseOcrJsonBatchChecked(err.text, images.length);
    console.warn(
      '[Claude Batch] Stream interrupted – returning complete pages:',
      JSON.stringify({
        ...err.usage,
        completePages: results.length,
        imageCount: images.length,
        maxTokens,
      }),
    );
    return {
      results,
      rawResponse: err.text,
      processingTimeMs: Date.now() - startTime,
      model: err.usage.model,
      inputTokens: err.usage.inputTokens,
      outputTokens: err.usage.outputTokens,
      stopReason: null,
      truncated: false,
      interrupted: true,
      parseProblem: problem,
      declinedAttempts: err.declinedAttempts,
    };
  }
  const { message: finalMessage, text, declinedAttempts: declined } = streamResult;

  console.log(
    '[Claude Batch] Done:',
    JSON.stringify({
      id: finalMessage.id,
      model: finalMessage.model,
      usage: finalMessage.usage,
      stop_reason: finalMessage.stop_reason,
      imageCount: images.length,
      maxTokens,
    }),
  );

  const truncated = finalMessage.stop_reason === 'max_tokens';
  if (truncated) {
    console.warn(
      `[Claude Batch] Output truncated at max_tokens=${maxTokens} (${images.length} images) – incomplete pages will be reported as errors`,
    );
  }

  // Useknutý poslední řádek JSONL se nenaparsuje a parser ho zahodí – vrácené
  // výsledky jsou tedy jen kompletní stránky; o zbytku rozhodne volající.
  const { results, problem: parseProblem } = parseOcrJsonBatchChecked(text, images.length);

  return {
    results,
    rawResponse: text,
    processingTimeMs: Date.now() - startTime,
    model: finalMessage.model,
    inputTokens: finalMessage.usage.input_tokens,
    outputTokens: finalMessage.usage.output_tokens,
    stopReason: finalMessage.stop_reason ?? null,
    truncated,
    interrupted: false,
    parseProblem,
    declinedAttempts: declined,
  };
}
