/**
 * Limity výstupu (`max_tokens`) textových volání LLM – jediné místo, odkud je
 * berou volání v workeru i webu a zároveň odhad rezervace kreditu (BIL-1):
 * rezervuje se max_tokens × výstupní sazba, takže limit a rezervace se nesmí
 * rozejít. OCR dávky mají vlastní výpočet (`batchMaxTokens` v packages/ocr).
 *
 * Limity zahrnují rezervu na thinking: u Sonnet 5.6 je vždy zapnutý, počítá se
 * do `max_tokens` a tentýž text má o ~30 % víc tokenů než u Sonnet 4.6. Bez
 * rezervy by odpověď skončila `max_tokens` dřív, než vznikne text.
 */
export const LLM_MAX_TOKENS = {
  /** Retranslace po editaci transkripce. */
  retranslate: 16_000,
  /** Překlad existujícího dokumentu do dalšího jazyka (příprava OCR jobu). */
  translateDocument: 16_000,
  /** Kontext svazku z přepisů stránek. */
  generateContext: 32_000,
  /** Strukturovaná metadata z kontextu svazku. */
  contextMetadata: 4096,
  /** Oprava kontextu jednoho dokumentu podle kontextu svazku. */
  fixContext: 6000,
  /** Překlad kontextu svazku. */
  translateContext: 32_000,
  /**
   * Kontext svazku z URL nebo vloženého textu. Volá se z webu bez streamu –
   * držet pod ~21 000, nad tím SDK nestreamovaný požadavek odmítne.
   */
  fetchContext: 20_000,
  /** Chat nad dokumentem. */
  chat: 16_000,
} as const;
