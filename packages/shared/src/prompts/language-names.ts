/**
 * Názvy jazyků vkládané do promptů (a do hlášek workeru). Jen pro jazyky
 * z `TRANSLATION_LANGUAGES` – jiný kód se do promptu nedostane: routy ho
 * odmítnou a handlery workeru jazyk z dat jobu a z DB před voláním ověřují.
 */

import type { TranslationLanguage } from '../languages';

/** English language names for prompts and user-facing messages */
export const LANGUAGE_NAMES: Record<TranslationLanguage, string> = {
  cs: 'Czech',
  en: 'English',
  de: 'German',
  fr: 'French',
  la: 'Latin',
};

/** Czech genitive forms for Czech-language prompts */
export const LANGUAGE_NAMES_CS_GENITIVE: Record<TranslationLanguage, string> = {
  cs: 'češtiny',
  en: 'angličtiny',
  de: 'němčiny',
  fr: 'francouzštiny',
  la: 'latiny',
};
