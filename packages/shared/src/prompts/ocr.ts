/**
 * Prompty OCR pipeline: systémové prompty, uživatelský prompt a textové bloky,
 * které se k němu skládají. Volání API a parsování výstupu je v `packages/ocr`.
 *
 * Znění promptů je součást chování produktu (kvalita i cena výstupu) – hlídají
 * ho snapshot testy `prompt-snapshots*.test.ts` na hranici volání API.
 */

import type { TranslationLanguage } from '../languages';
import { LANGUAGE_NAMES } from './language-names';

/** Režim zpracování stránky (shodný s `ProcessingMode` v `packages/ocr`). */
export type OcrPromptMode = 'transcribe+translate' | 'translate';

/** Systémový prompt režimu `transcribe+translate` (přepis + překlad + kontext + glosář). */
export const OCR_SYSTEM_PROMPT = `You are an expert in paleography and historical manuscripts. Transcribe the text from this manuscript. Use your knowledge of historical orthography to disambiguate unclear characters (e.g. long ſ looks like f — always transcribe it as s). Then translate the transcribed text fully into the modern standard form of the language the user writes in. Do not summarize — translate the complete text. Preserve all references and citations. Use square brackets to clarify archaic terms or add context a modern reader would need. Then add a brief contextual explanation and a glossary. Respond in the user's language.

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

/** Systémový prompt režimu `translate` – čitelný text bez paleografického přepisu. */
export const TRANSLATE_ONLY_SYSTEM_PROMPT = `You are an expert in historical languages and translation. The image shows a historical text that is already readable (e.g., a 19th century printed edition of a medieval text). Your task is to translate it into the modern standard form of the language the user writes in. Do not perform paleographic transcription — the text is already legible. Focus on accurate translation, context, and glossary.

IMPORTANT: Return your response as valid JSON with this exact structure:
{
  "transcription": "",
  "detectedLanguage": "ISO language code of the original, e.g. cs-old, de-old, la",
  "translation": "full translation in markdown (preserve structure, headings, line breaks)",
  "translationLanguage": "ISO code of translation language, e.g. cs, en, de",
  "context": "page-specific context only: identify biblical quotes, literary references, named persons, places, or events mentioned on THIS page. Do NOT repeat general information about the work.",
  "glossary": [
    {"term": "term", "definition": "definition"}
  ]
}

Use \\n for newlines inside JSON strings. Return ONLY the JSON object, no markdown fences, no extra text.`;

/** Dodatek k systémovému promptu u dávek – výstup JSONL s `imageIndex`. */
export const BATCH_OCR_INSTRUCTION = `You will receive multiple manuscript page images. Process each one independently but use context from all pages to improve accuracy.

Return results as JSONL (one JSON object per line), in the same order as the images. Each object MUST include an "imageIndex" field (0-based, matching the image order).

Each line must be a valid JSON object with this structure:
{"imageIndex": 0, "transcription": "...", "detectedLanguage": "...", "translation": "...", "translationLanguage": "...", "context": "page-specific context only (see below)", "glossary": [{"term": "...", "definition": "..."}]}

The "context" field must contain ONLY information specific to that page: biblical quotes and their source, literary references, named persons, places, or events. Do NOT repeat general information about the work (author, date, genre) — that is already known from the collection context.

Use \\n for newlines inside JSON strings. Return ONLY the JSONL lines, no markdown fences, no extra text.`;

/** Systémový prompt OCR jedné stránky podle režimu. */
export function ocrSystemPrompt(mode: OcrPromptMode | undefined): string {
  return mode === 'translate' ? TRANSLATE_ONLY_SYSTEM_PROMPT : OCR_SYSTEM_PROMPT;
}

/** Systémový prompt OCR dávky podle režimu. */
export function ocrBatchSystemPrompt(mode: OcrPromptMode | undefined): string {
  return ocrSystemPrompt(mode) + '\n\n' + BATCH_OCR_INSTRUCTION;
}

/** Popisek s indexem, který v dávce předchází každému obrázku. */
export function ocrImageIndexLabel(i: number): string {
  return `imageIndex ${i}:`;
}

/**
 * Uživatelský prompt OCR s výslovně uvedeným cílovým jazykem. Systémový prompt
 * říká „přelož do jazyka, kterým píše uživatel“ – samotná česká věta tak pro
 * `de`/`fr`/`la` vedla k českému překladu za plnou cenu.
 *
 * V režimu `translate` žádá překlad, ne přepis – systémový prompt tohoto režimu
 * přepis zakazuje a pokyn „Přepiš text…“ mu odporoval.
 */
export function ocrUserPrompt(language: TranslationLanguage, mode?: OcrPromptMode): string {
  if (mode === 'translate') {
    if (language === 'cs') {
      return (
        'Přelož text z tohoto obrázku. Překlad, kontext a glosář napiš česky ' +
        '(translationLanguage: "cs").'
      );
    }
    const name = LANGUAGE_NAMES[language];
    return (
      `Translate the text in this image. Write the translation, the context and the glossary in ${name} ` +
      `(translationLanguage: "${language}").`
    );
  }
  if (language === 'cs') {
    return (
      'Přepiš text z tohoto rukopisu. Překlad, kontext a glosář napiš česky ' +
      '(translationLanguage: "cs").'
    );
  }
  const name = LANGUAGE_NAMES[language];
  return (
    `Transcribe the text from this manuscript. Write the translation, the context and the glossary in ${name} ` +
    `(translationLanguage: "${language}").`
  );
}

/**
 * Celý uživatelský prompt OCR: u svazku s kontextem se před pokyn k přepisu
 * (v režimu `translate` k překladu) vkládá kontext svazku (uvozený česky jen
 * pro češtinu).
 */
export function buildOcrUserPrompt(
  language: TranslationLanguage,
  collectionContext: string | null,
  mode?: OcrPromptMode,
): string {
  const transcribePrompt = ocrUserPrompt(language, mode);
  const contextPrefix =
    language === 'cs'
      ? 'Kontext díla (použij pro lepší porozumění dokumentu):'
      : 'Context of the work (use for better understanding of the document):';
  if (collectionContext) {
    return `${contextPrefix}\n${collectionContext}\n\n---\n\n${transcribePrompt}`;
  }
  return transcribePrompt;
}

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

/** Textový blok s kontextem předchozích stránek, který se vkládá před uživatelský prompt. */
export function buildPreviousContextBlock(
  language: string | undefined,
  previousContext: string,
): string {
  return `${previousContextPrefix(language)}\n${previousContext}`;
}

/**
 * Kontext z předchozích stránek svazku – jejich přepisy v pořadí stránek.
 * Popisek stránky je ve stejném jazyce jako uvozovací věta
 * (`previousContextPrefix`): česky pro český a neurčený cílový jazyk, jinak
 * anglicky. Zkrácení na limit tokenů dělá volající.
 */
export function buildPreviousPagesContext(transcriptions: string[], language?: string): string {
  const pageLabel = language === undefined || language === 'cs' ? 'Stránka' : 'Page';
  return transcriptions
    .map((transcription, i) => `[${pageLabel} ${i + 1}]\n${transcription}`)
    .join('\n\n---\n\n');
}

/**
 * Zadání pro `claude` CLI (`LLM_PROVIDER=claude-cli`, jen vývoj): kontext
 * předchozích stránek a uživatelský prompt v jednom textu.
 */
export function buildCliOcrUserPrompt(
  userPrompt: string,
  previousContext: string | undefined,
  language: string | undefined,
): string {
  let fullPrompt = '';
  if (previousContext) {
    fullPrompt += `${previousContextPrefix(language)}\n${previousContext}\n\n`;
  }
  fullPrompt += userPrompt;
  return fullPrompt;
}

/** Pokyn pro `claude` CLI, aby si obrázek načetl ze souboru – jediná část specifická pro CLI. */
export function buildCliImagePrompt(imagePath: string, userPrompt: string): string {
  return `First, read the image file at ${imagePath}. Then:\n\n${userPrompt}`;
}
