/**
 * Názvy jazyků vkládané do promptů (a do hlášek workeru). Kód mimo seznam se do
 * promptu vkládá tak, jak je – API přijímá jen jazyky z `TRANSLATION_LANGUAGES`.
 */

/** English language names for prompts and user-facing messages */
export const LANGUAGE_NAMES: Record<string, string> = {
  cs: 'Czech',
  en: 'English',
  de: 'German',
  fr: 'French',
  la: 'Latin',
};

/** Czech genitive forms for Czech-language prompts */
export const LANGUAGE_NAMES_CS_GENITIVE: Record<string, string> = {
  cs: 'češtiny',
  en: 'angličtiny',
  de: 'němčiny',
  fr: 'francouzštiny',
  la: 'latiny',
};
