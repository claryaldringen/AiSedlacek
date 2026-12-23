/**
 * Klient Claude a textová volání – jediné místo, které vytváří klienta SDK,
 * staví textový požadavek a hlídá stream. Routy a handlery ho jen volají;
 * účtování (rezervace, vyúčtování spotřeby) zůstává u volajících (`packages/db`).
 *
 * Samostatný vstup `@ai-sedlacek/ocr/claude`: nezávisí na sharp, Prismě ani
 * billingu, takže ho routy bez obrázků (kontext, metadata) berou bez zbytku
 * balíčku. OCR požadavek (beta endpoint se serverovým fallbackem) staví
 * `process.ts` nad stejným klientem a hlídačem streamu.
 *
 * Model a `effort` předává volající z `@ai-sedlacek/shared` (`models.ts`) –
 * tady žádné ID modelu není.
 */

import Anthropic from '@anthropic-ai/sdk';

// ── Klient ───────────────────────────────────────────────

/**
 * Nový klient s výchozím nastavením SDK: klíč z `ANTHROPIC_API_KEY`, timeout
 * 10 min, 2 opakování. Webové routy si berou jeden na request, OCR jeden na
 * volání.
 */
export function createClaudeClient(): Anthropic {
  return new Anthropic();
}

let sharedClient: Anthropic | null = null;

/** Sdílený klient procesu (worker) – vzniká při prvním volání. */
export function sharedClaudeClient(): Anthropic {
  if (!sharedClient) {
    sharedClient = createClaudeClient();
  }
  return sharedClient;
}

// ── Požadavek a odpověď ──────────────────────────────────

export type ClaudeEffort = NonNullable<Anthropic.OutputConfig['effort']>;

/** Textové volání: model, limit výstupu, úroveň uvažování a zprávy. */
export interface TextRequest {
  model: string;
  /** `max_tokens` – včetně thinkingu, který se do limitu počítá. */
  maxTokens: number;
  effort: ClaudeEffort;
  /** Prázdný nebo chybějící systémový prompt se neposílá. */
  system?: string;
  messages: Anthropic.MessageParam[];
}

export interface LlmResponse {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** stop_reason z API (u claude-cli vždy 'end_turn'). Jiná hodnota než 'end_turn' = neúplný výstup. */
  stopReason: string | null;
}

/**
 * Parametry textového požadavku pro SDK. Bez `temperature` – Sonnet 5.6 ji
 * odmítá; thinking je vždy zapnutý a jeho hloubku řídí `effort`.
 */
function textRequestParams(request: TextRequest): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: request.model,
    max_tokens: request.maxTokens,
    output_config: { effort: request.effort },
    ...(request.system ? { system: request.system } : {}),
    messages: request.messages,
  };
}

/** Text odpovědi – jen bloky typu `text` (odpověď může začínat bloky `thinking`). */
export function messageText(message: {
  content: readonly ({ type: 'text'; text: string } | { type: string })[];
}): string {
  return message.content
    .flatMap((block) => (block.type === 'text' && 'text' in block ? [block.text] : []))
    .join('');
}

/** Odpověď SDK ve tvaru, se kterým pracují volající (text, model a spotřeba k vyúčtování). */
export function toLlmResponse(message: Anthropic.Message): LlmResponse {
  return {
    text: messageText(message),
    model: message.model,
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
    stopReason: message.stop_reason,
  };
}

// ── Nestreamované volání ─────────────────────────────────

/**
 * Nestreamované textové volání (`messages.create`). Jen pro krátké výstupy:
 * nad ~21 000 `max_tokens` SDK nestreamovaný požadavek odmítne. `stopReason`
 * vyhodnocuje volající (useknutý výstup, odmítnutí).
 */
export async function createTextMessage(
  client: Anthropic,
  request: TextRequest,
): Promise<LlmResponse> {
  return toLlmResponse(await client.messages.create(textRequestParams(request)));
}

// ── Stream ───────────────────────────────────────────────

/** Co hlídač potřebuje ze streamu SDK (`MessageStream` i `BetaMessageStream`). */
interface WatchableStream<M> {
  on(event: 'streamEvent', listener: (event: unknown, snapshot: M) => void): unknown;
  abort(): void;
}

export interface StreamWatch<M> {
  /**
   * Poslední snapshot zprávy. Když spojení skončí bez `message_stop`, SDK
   * `currentMessage` při ukončení requestu vynuluje – spotřeba přitom vznikla.
   * SDK snapshot průběžně mutuje, odkaz tak nese poslední stav.
   */
  readonly lastSnapshot: M | undefined;
  /** Stream ukončil limit ticha (ne chyba API ani volající). */
  readonly idleTimedOut: boolean;
  /** Zruší časovač – volat vždy po skončení streamu. */
  stop(): void;
}

/**
 * Drží poslední snapshot streamu a hlídá limit ticha: stream, který déle než
 * `idleTimeoutMs` nepošle žádnou událost, se ukončí (`abort()` odmítne
 * `finalMessage()`). Timeout SDK hlídá u streamu jen příchod hlaviček –
 * spojení, které uprostřed generování tiše zamrzne, by jinak drželo job
 * (a rezervaci kreditu) donekonečna. Bez `idleTimeoutMs` se limit nehlídá.
 */
export function watchStream<M>(
  stream: WatchableStream<M>,
  options: { idleTimeoutMs?: number; logTag: string },
): StreamWatch<M> {
  const { idleTimeoutMs, logTag } = options;
  let lastSnapshot: M | undefined;
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdleTimer = (): void => {
    if (idleTimeoutMs === undefined) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      console.warn(`${logTag} Stream bez události ${idleTimeoutMs / 1000} s – ukončuji spojení`);
      stream.abort();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  stream.on('streamEvent', (_event, snapshot) => {
    lastSnapshot = snapshot;
    armIdleTimer();
  });
  armIdleTimer();
  return {
    get lastSnapshot() {
      return lastSnapshot;
    },
    get idleTimedOut() {
      return idleTimedOut;
    },
    stop: () => clearTimeout(idleTimer),
  };
}

/**
 * Výstupní tokeny přerušeného streamu. Počítadlo API přijde až v závěrečném
 * `message_delta` – do té doby odhad z vygenerovaných znaků; bere se vyšší
 * z obou, nejvýš limit volání (víc model vygenerovat nemohl).
 */
export function estimatePartialOutputTokens(params: {
  reportedOutputTokens: number;
  generatedChars: number;
  charsPerToken: number;
  maxTokens: number;
}): number {
  return Math.min(
    params.maxTokens,
    Math.max(params.reportedOutputTokens, Math.ceil(params.generatedChars / params.charsPerToken)),
  );
}

/** Odhad tokenů z vygenerovaných znaků přerušené textové odpovědi (tokenizer Sonnet 5.6). */
const TEXT_CHARS_PER_TOKEN = 3;

/** Spotřeba přerušeného textového volání – vstup a model z `message_start`, výstup odhadem. */
export interface LlmPartialUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Textové volání přerušené po `message_start` (chyba spojení, idle timeout,
 * zrušení volajícím): Anthropic spotřebu účtuje, proto ji chyba nese
 * a volající ji vyúčtuje. Původní chyba je v `cause`.
 */
export class LlmStreamInterruptedError extends Error {
  constructor(
    reason: string,
    readonly partial: LlmPartialUsage,
    cause: unknown,
  ) {
    super(`Volání LLM přerušeno – ${reason}`, { cause });
    this.name = 'LlmStreamInterruptedError';
  }
}

export interface TextStreamOptions {
  /** Prefix logu hlídače streamu, např. `[LLM]`. */
  logTag: string;
  /** Limit ticha streamu; bez hodnoty se nehlídá (chat – ukončuje ho klient). */
  idleTimeoutMs?: number;
  /** Průběžný text odpovědi (jen bloky `text`). */
  onText?: (delta: string) => void;
  /**
   * Z čeho se u přerušeného streamu odhadne výstup:
   * - `snapshot` (výchozí) – textové bloky posledního snapshotu zprávy,
   * - `stream` – znaky předané do `onText` (text, který už odešel dál).
   * Známá mezera v obou případech: thinking přerušené odpovědi se z proudu
   * změřit nedá a neúčtuje se.
   */
  partialOutputFrom?: 'snapshot' | 'stream';
}

export interface TextStream {
  /** Ukončí generování; `finalMessage` pak skončí chybou (viz níže). */
  abort(): void;
  /**
   * Hotová zpráva. Při chybě po `message_start` odmítne
   * `LlmStreamInterruptedError` se spotřebou k vyúčtování, při chybě před ním
   * (žádná spotřeba nevznikla) původní chybou beze změny.
   */
  finalMessage: Promise<Anthropic.Message>;
}

/**
 * Streamované textové volání (`messages.stream`) – pro dlouhé výstupy (limity až
 * 32 000 tokenů, které SDK nestreamovaně odmítá) a pro průběžné odesílání textu.
 * Chyba vytvoření streamu se vyhodí synchronně.
 */
export function openTextStream(
  client: Anthropic,
  request: TextRequest,
  options: TextStreamOptions,
): TextStream {
  const { idleTimeoutMs, onText } = options;
  const fromStream = options.partialOutputFrom === 'stream';
  const stream = client.messages.stream(textRequestParams(request));
  const watch = watchStream<Anthropic.Message>(stream, { idleTimeoutMs, logTag: options.logTag });
  let streamedChars = 0;
  if (onText || fromStream) {
    stream.on('text', (text) => {
      streamedChars += text.length;
      onText?.(text);
    });
  }

  const finalMessage = (async (): Promise<Anthropic.Message> => {
    try {
      return await stream.finalMessage();
    } catch (err) {
      const snapshot = stream.currentMessage ?? watch.lastSnapshot;
      // Bez snapshotu (chyba před message_start) žádná spotřeba nevznikla
      if (!snapshot) throw err;
      const generatedChars = fromStream
        ? streamedChars
        : snapshot.content.reduce(
            (n, block) => n + (block.type === 'text' ? block.text.length : 0),
            0,
          );
      throw new LlmStreamInterruptedError(
        watch.idleTimedOut
          ? `stream bez události ${(idleTimeoutMs ?? 0) / 1000} s`
          : 'stream skončil chybou',
        {
          model: snapshot.model,
          inputTokens: snapshot.usage.input_tokens,
          outputTokens: estimatePartialOutputTokens({
            reportedOutputTokens: snapshot.usage.output_tokens,
            generatedChars,
            charsPerToken: TEXT_CHARS_PER_TOKEN,
            maxTokens: request.maxTokens,
          }),
        },
        err,
      );
    } finally {
      watch.stop();
    }
  })();
  // Chybu dostane ten, kdo na `finalMessage` čeká; bez čekajícího nesmí skončit
  // jako neošetřené odmítnutí (to by shodilo proces).
  finalMessage.catch(() => {});

  return { abort: () => stream.abort(), finalMessage };
}

/** Streamované textové volání bez průběžného čtení – počká na celou odpověď. */
export async function streamTextMessage(
  client: Anthropic,
  request: TextRequest,
  options: TextStreamOptions,
): Promise<LlmResponse> {
  return toLlmResponse(await openTextStream(client, request, options).finalMessage);
}
