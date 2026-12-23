import { describe, it, expect } from 'vitest';
import {
  INCOMPLETE_CHAT_USAGE,
  addChatUsage,
  addChatUsageToDocument,
  chatUsageFromEvent,
  isChatRefusal,
  isChatTruncated,
  markLastAnswerTruncated,
  messagesAfterChatError,
  toChatRequestMessages,
} from '../chat-usage';

const USAGE = { inputTokens: 1200, outputTokens: 80, model: 'claude-sonnet-4-6' };

describe('chatUsageFromEvent – spotřeba z událostí SSE chatu', () => {
  it('done nese tokeny i skutečně odečtené kredity', () => {
    expect(chatUsageFromEvent({ type: 'done', usage: USAGE, chargedCredits: 4321 })).toEqual({
      ...USAGE,
      chargedCredits: 4321,
    });
  });

  it('error po přerušení nese částečnou spotřebu, která se naúčtovala', () => {
    expect(
      chatUsageFromEvent({ type: 'error', error: 'x', usage: USAGE, chargedCredits: 2500 }),
    ).toEqual({ ...USAGE, chargedCredits: 2500 });
  });

  it('error bez spotřeby a ostatní události spotřebu nenesou', () => {
    expect(chatUsageFromEvent({ type: 'error', error: 'x' })).toBeNull();
    expect(chatUsageFromEvent({ type: 'text', text: 'Ahoj' })).toBeNull();
  });

  it('done ze starší verze serveru (bez kreditů) – jen tokeny', () => {
    expect(chatUsageFromEvent({ type: 'done', usage: USAGE })).toEqual(USAGE);
  });
});

describe('addChatUsage – souhrn chatu dokumentu', () => {
  it('sčítá tokeny i skutečné kredity všech odpovědí včetně přerušených', () => {
    let state = addChatUsage({}, { ...USAGE, chargedCredits: 4321 });
    state = addChatUsage(state, { ...USAGE, outputTokens: 20, chargedCredits: 2500 });
    expect(state).toEqual({
      chatInputTokens: 2400,
      chatOutputTokens: 100,
      chatModel: 'claude-sonnet-4-6',
      chatChargedCredits: 6821,
      chatChargeIncomplete: false,
    });
  });

  it('odpověď bez známého odečtu označí cenu jako neúplnou, součty nemění', () => {
    const state = addChatUsage(
      { chatInputTokens: 10, chatOutputTokens: 5, chatModel: 'm', chatChargedCredits: 100 },
      INCOMPLETE_CHAT_USAGE,
    );
    expect(state).toEqual({
      chatInputTokens: 10,
      chatOutputTokens: 5,
      chatModel: 'm',
      chatChargedCredits: 100,
      chatChargeIncomplete: true,
    });
  });
});

// Uživatel během odpovědi chatu přepne na jinou stránku: spotřeba patří dokumentu,
// ke kterému se odpověď psala, a nesmí panel přepnout zpět na jeho obsah.
describe('addChatUsageToDocument – spotřeba jen k dokumentu, ke kterému odpověď patří', () => {
  const docA = { id: 'doc-a', transcription: 'A' };
  const docB = { id: 'doc-b', transcription: 'B' };

  it('přičte spotřebu, když panel ukazuje stejný dokument', () => {
    expect(addChatUsageToDocument(docA, 'doc-a', { ...USAGE, chargedCredits: 10 })).toEqual({
      ...docA,
      chatInputTokens: 1200,
      chatOutputTokens: 80,
      chatModel: 'claude-sonnet-4-6',
      chatChargedCredits: 10,
      chatChargeIncomplete: false,
    });
  });

  it('nechá panel beze změny, když už ukazuje jiný dokument', () => {
    const current = docB;
    expect(addChatUsageToDocument(current, 'doc-a', { ...USAGE, chargedCredits: 10 })).toBe(
      current,
    );
  });

  it('nechá prázdný panel prázdný (stránka se ještě načítá)', () => {
    expect(addChatUsageToDocument(null, 'doc-a', USAGE)).toBeNull();
  });
});

describe('konec odpovědi chatu – odmítnutí a zkrácení', () => {
  const USER = { role: 'user' as const, content: 'Co tu stojí?' };

  it('odmítnutí pozná jen z error s reason refusal; i tak nese vyúčtovanou spotřebu', () => {
    const refusal = {
      type: 'error',
      error: 'Model odmítl',
      reason: 'refusal',
      usage: USAGE,
      chargedCredits: 900,
    };
    expect(isChatRefusal(refusal)).toBe(true);
    expect(chatUsageFromEvent(refusal)).toEqual({ ...USAGE, chargedCredits: 900 });
    expect(isChatRefusal({ type: 'error', error: 'x' })).toBe(false);
    expect(isChatRefusal({ type: 'done', reason: 'refusal' })).toBe(false);
  });

  it('zkrácení pozná jen z done s truncated', () => {
    expect(isChatTruncated({ type: 'done', usage: USAGE, truncated: true })).toBe(true);
    expect(isChatTruncated({ type: 'done', usage: USAGE })).toBe(false);
    expect(isChatTruncated({ type: 'error', truncated: true })).toBe(false);
  });

  it('odmítnutí: rozepsaná odpověď (i s návrhem úpravy) se zahodí, zůstane jen hláška', () => {
    const partial = {
      role: 'assistant' as const,
      content: '<update field="context">\nnávrh\n</update>',
    };
    expect(messagesAfterChatError([USER, partial], 'Chyba: odmítnuto', true)).toEqual([
      USER,
      { role: 'assistant', content: 'Chyba: odmítnuto' },
    ]);
  });

  it('jiná chyba: rozepsaný text zůstává, prázdná bublina mizí', () => {
    const partial = { role: 'assistant' as const, content: 'Rozepsaná odpo' };
    expect(messagesAfterChatError([USER, partial], 'Chyba: spojení', false)).toEqual([
      USER,
      partial,
      { role: 'assistant', content: 'Chyba: spojení' },
    ]);
    expect(
      messagesAfterChatError([USER, { role: 'assistant', content: '' }], 'Chyba: x', false),
    ).toEqual([USER, { role: 'assistant', content: 'Chyba: x' }]);
  });

  it('odmítnutí před první bublinou odpovědi zprávu uživatele nezahodí', () => {
    expect(messagesAfterChatError([USER], 'Chyba: x', true)).toEqual([
      USER,
      { role: 'assistant', content: 'Chyba: x' },
    ]);
  });

  it('zkrácení označí poslední odpověď a text nechá; do API se značka neposílá', () => {
    const answer = { role: 'assistant' as const, content: 'Dlouhá odpověď, která se neveš' };
    const marked = markLastAnswerTruncated([USER, answer]);
    expect(marked).toEqual([USER, { ...answer, truncated: true }]);
    expect(markLastAnswerTruncated([USER])).toEqual([USER]);
    expect(toChatRequestMessages(marked)).toEqual([USER, answer]);
  });

  it('prázdná useknutá odpověď se do API neposílá', () => {
    const marked = markLastAnswerTruncated([USER, { role: 'assistant', content: '' }]);
    const next = { role: 'user' as const, content: 'Pokračuj' };
    expect(toChatRequestMessages([...marked, next])).toEqual([USER, next]);
  });
});
