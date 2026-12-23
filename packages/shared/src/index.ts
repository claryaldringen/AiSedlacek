export type {
  OcrTier,
  OcrEngineName,
  DocumentClassification,
  BoundingBox,
  SegmentedLine,
  OcrEngineResult,
  ProcessingResult,
  ConsolidationResult,
  OcrOptions,
  TranskribusConfig,
  KrakenConfig,
  OllamaConfig,
  StructuredOcrResult,
} from './types';

export type { IOcrEngine } from './domain/ocr-engine';
export type { ITranslator } from './domain/translator';
export type { IPreprocessor } from './domain/preprocessor';
export type { ILayoutClassifier } from './domain/classifier';
export type { IStorageProvider, StorageResult, StoredImageExtension } from './domain/storage';
export { STORED_IMAGE_EXTENSIONS } from './domain/storage';
export type { IEmailProvider } from './domain/email';

// Prompty – seznam exportů je v prompts/index.ts
export * from './prompts';

export { TRANSLATION_LANGUAGES, isTranslationLanguage } from './languages';
export type { TranslationLanguage } from './languages';
export { OCR_MODEL, OCR_EFFORT, TEXT_MODEL, TEXT_EFFORT, NON_DEDUP_MODELS } from './models';
export { LLM_MAX_TOKENS } from './llm-limits';
export {
  JOB_ERROR_CODES,
  isJobErrorCode,
  FIX_CONTEXT_SKIPPED_NOTE,
  countFixContextSkipped,
} from './job-errors';
export type { JobErrorCode } from './job-errors';
export {
  MODEL_PRICING_USD,
  BILLING,
  modelRates,
  usageCostUsd,
  usagePriceCzk,
  creditsForUsage,
  czkToCredits,
  creditsToCzk,
  BILLED_PRE_OUTPUT_REFUSAL_CATEGORIES,
  isRefusalBilled,
  estimateInputTokens,
  MAX_IMAGE_INPUT_TOKENS,
  MESSAGE_OVERHEAD_TOKENS,
  reservationCredits,
} from './pricing';
