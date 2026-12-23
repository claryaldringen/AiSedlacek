/**
 * Názvy jazyků pro prompty a hlášky – zdroj je u promptů v packages/shared.
 */
import { isTranslationLanguage, type TranslationLanguage } from '@ai-sedlacek/shared';
import { JobError } from './job-error';

export { LANGUAGE_NAMES, LANGUAGE_NAMES_CS_GENITIVE } from '@ai-sedlacek/shared';

/**
 * Jazyk z dat jobu nebo z DB, než se vloží do promptu: jen jazyk ze seznamu
 * jazyků překladu. Cokoli jiného (starší data, ručně založený job) skončí
 * srozumitelnou chybou PŘED rezervací kreditu a voláním modelu – do promptu se
 * tak nikdy nedostane holý kód ani volný text. `what` popisuje, o jaký jazyk jde
 * (např. „Cílový jazyk překladu“).
 */
export function requireTranslationLanguage(value: unknown, what: string): TranslationLanguage {
  if (isTranslationLanguage(value)) return value;
  // Hodnota může být cokoli – do hlášky jen krátký, escapovaný výřez
  const shown = JSON.stringify(typeof value === 'string' ? value.slice(0, 20) : (value ?? null));
  throw new JobError('unknown', `${what} ${shown} není podporovaný – zpracování se nespustilo`);
}
