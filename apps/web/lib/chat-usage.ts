/**
 * Cena chatu v panelu metadat: skutečně odečtené kredity, které server posílá
 * v SSE událostech chatu (`done`, a po přerušení i `error` s částečnou
 * spotřebou). Odhad jen tehdy, když odpověď skončila bez takové události
 * (spojení spadlo, klient přerušil) – pak skutečný odečet UI nezná.
 */

export interface ChatTokenUsage {
  inputTokens: number;
  outputTokens: number;
  model: string;
  /** Skutečně odečtené kredity za odpověď (server); chybí u starší verze serveru. */
  chargedCredits?: number;
  /** Odpověď skončila bez události o vyúčtování – její skutečný odečet UI nezná. */
  incomplete?: boolean;
}

/** Událost SSE z `/api/documents/[id]/chat`. */
export interface ChatStreamEvent {
  type: string;
  text?: string;
  error?: string;
  usage?: { inputTokens: number; outputTokens: number; model: string };
  chargedCredits?: number;
  /** Jen u `done`: odpověď narazila na limit výstupu (`max_tokens`) a je useknutá. */
  truncated?: boolean;
  /**
   * Jen u `error`: `refusal` = model odmítl odpovědět. Rozepsaný text odpovědi
   * se pak zahazuje (nesmí z něj vzniknout návrh úpravy dokumentu).
   */
  reason?: string;
}

/** Zpráva konverzace v panelu chatu. */
export interface ChatPanelMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Odpověď modelu byla useknuta limitem výstupu – UI k ní připíše poznámku. */
  truncated?: boolean;
}

/** Model odpověď odmítl (`error` s `reason: 'refusal'`)? */
export function isChatRefusal(event: ChatStreamEvent): boolean {
  return event.type === 'error' && event.reason === 'refusal';
}

/** Odpověď skončila useknutá limitem výstupu (`done` s `truncated`)? */
export function isChatTruncated(event: ChatStreamEvent): boolean {
  return event.type === 'done' && event.truncated === true;
}

/**
 * Konverzace po chybě odpovědi: prázdná rozepsaná bublina zmizí a přidá se
 * chybová zpráva. Při odmítnutí (`dropPartialAnswer`) se zahodí i už rozepsaný
 * text poslední odpovědi – jinak by z něj panel dál nabízel návrh úpravy.
 */
export function messagesAfterChatError(
  messages: readonly ChatPanelMessage[],
  errorText: string,
  dropPartialAnswer: boolean,
): ChatPanelMessage[] {
  const last = messages[messages.length - 1];
  const kept = dropPartialAnswer && last?.role === 'assistant' ? messages.slice(0, -1) : messages;
  return [...kept.filter((m) => m.content !== ''), { role: 'assistant', content: errorText }];
}

/** Označí poslední odpověď modelu jako useknutou. */
export function markLastAnswerTruncated(messages: readonly ChatPanelMessage[]): ChatPanelMessage[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') return [...messages];
  return [...messages.slice(0, -1), { ...last, truncated: true }];
}

/**
 * Zprávy ve tvaru, který bere API chatu (jen role a text). Prázdné bubliny
 * (odpověď useknutá dřív, než model napsal text) se neposílají – server by
 * celý požadavek odmítl jako neplatný.
 */
export function toChatRequestMessages(
  messages: readonly ChatPanelMessage[],
): { role: 'user' | 'assistant'; content: string }[] {
  return messages
    .filter((m) => m.content.trim() !== '')
    .map(({ role, content }) => ({ role, content }));
}

/**
 * Spotřeba odpovědi z události SSE: `done` vždy (s usage), `error` jen když
 * server stihl naúčtovat částečnou spotřebu přerušené odpovědi. Jinak null.
 */
export function chatUsageFromEvent(event: ChatStreamEvent): ChatTokenUsage | null {
  if (event.type !== 'done' && event.type !== 'error') return null;
  if (!event.usage) return null;
  if (event.type === 'error' && typeof event.chargedCredits !== 'number') return null;
  return {
    ...event.usage,
    ...(typeof event.chargedCredits === 'number' ? { chargedCredits: event.chargedCredits } : {}),
  };
}

/** Spotřeba odpovědi, která skončila bez události o vyúčtování. */
export const INCOMPLETE_CHAT_USAGE: ChatTokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  model: '',
  incomplete: true,
};

export interface ChatUsageState {
  chatInputTokens?: number;
  chatOutputTokens?: number;
  chatModel?: string;
  /** Součet skutečně odečtených kreditů za chat v této relaci. */
  chatChargedCredits?: number;
  /** Některá odpověď skončila bez známého odečtu → cena chatu je neúplná. */
  chatChargeIncomplete?: boolean;
}

/** Přičte spotřebu odpovědi k souhrnu chatu dokumentu. */
export function addChatUsage<T extends ChatUsageState>(state: T, usage: ChatTokenUsage): T {
  return {
    ...state,
    chatInputTokens: (state.chatInputTokens ?? 0) + usage.inputTokens,
    chatOutputTokens: (state.chatOutputTokens ?? 0) + usage.outputTokens,
    chatModel: usage.model || state.chatModel,
    chatChargedCredits:
      usage.chargedCredits !== undefined
        ? (state.chatChargedCredits ?? 0) + usage.chargedCredits
        : state.chatChargedCredits,
    chatChargeIncomplete: Boolean(state.chatChargeIncomplete || usage.incomplete),
  };
}

/**
 * Přičte spotřebu odpovědi chatu k dokumentu v panelu – jen když panel pořád
 * ukazuje dokument, ke kterému se odpověď psala. Uživatel mohl během odpovědi
 * přepnout na jinou stránku; spotřeba se pak nesmí zapsat do jejího panelu
 * (a už vůbec ne panel přepnout zpět na obsah původního dokumentu).
 * Určeno pro funkční update stavu: `setResult((prev) => addChatUsageToDocument(prev, id, u))`.
 */
export function addChatUsageToDocument<T extends ChatUsageState & { id: string }>(
  current: T | null,
  documentId: string,
  usage: ChatTokenUsage,
): T | null {
  if (!current || current.id !== documentId) return current;
  return addChatUsage(current, usage);
}
