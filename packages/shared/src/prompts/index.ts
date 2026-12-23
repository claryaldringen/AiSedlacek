/**
 * Všechny texty promptů posílané do Claude – systémové prompty i šablony
 * uživatelských zpráv. Jediné místo, kde se znění promptů mění.
 *
 * Jen čisté řetězce a funkce bez závislostí (balíček berou i klientské
 * komponenty). Znění je součást chování produktu: změna promptu mění kvalitu
 * i cenu výstupu, proto ho hlídají snapshot testy na hranici volání API
 * (`prompt-snapshots*.test.ts` v packages/ocr, apps/worker a apps/web).
 */

export {
  OCR_SYSTEM_PROMPT,
  TRANSLATE_ONLY_SYSTEM_PROMPT,
  BATCH_OCR_INSTRUCTION,
  ocrSystemPrompt,
  ocrBatchSystemPrompt,
  ocrImageIndexLabel,
  ocrUserPrompt,
  buildOcrUserPrompt,
  previousContextPrefix,
  buildPreviousContextBlock,
  buildPreviousPagesContext,
  buildCliOcrUserPrompt,
  buildCliImagePrompt,
} from './ocr';
export type { OcrPromptMode } from './ocr';

export { buildRetranslatePrompt, buildTranslateDocumentPrompt } from './translation';

export {
  GENERATE_CONTEXT_MAX_CHARS,
  buildGenerateContextPrompt,
  buildContextMetadataPrompt,
  buildTranslateContextPrompt,
  buildFixDocumentContextPrompt,
  fetchContextSourceLabel,
  buildMergeContextPrompt,
  buildContextFromUrlPrompt,
  buildContextFromTextPrompt,
} from './context';

export { CHAT_SYSTEM_PROMPT, buildChatContextText } from './chat';

export { LANGUAGE_NAMES, LANGUAGE_NAMES_CS_GENITIVE } from './language-names';

export {
  CLASSIFY_LAYOUT_PROMPT,
  OCR_TRANSCRIPTION_PROMPT,
  buildConsolidationPrompt,
  buildPolishPrompt,
} from './ensemble';
