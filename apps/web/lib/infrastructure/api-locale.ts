import { getTranslations } from 'next-intl/server';
import { isTranslationLanguage, type TranslationLanguage } from '@ai-sedlacek/shared';
import { routing } from '@/i18n/routing';

export function getLocaleFromRequest(request: Request): string {
  const header = request.headers.get('x-locale');
  if (header && routing.locales.includes(header as (typeof routing.locales)[number])) {
    return header;
  }
  return routing.defaultLocale;
}

export async function getApiTranslations(
  request: Request,
  namespace: string,
): Promise<ReturnType<typeof getTranslations>> {
  const locale = getLocaleFromRequest(request);
  return getTranslations({ locale, namespace });
}

/**
 * Jazyk, ve kterém se píše (a pod kterým se ukládá) kontext svazku: jazyk
 * rozhraní uživatele z požadavku – hlavička `X-Locale` (posílá ji `apiFetch`),
 * a když chybí nebo není v seznamu, první jazyk z `Accept-Language` (primární
 * subtag bez váhy `;q=`, malými písmeny). Kód se vkládá do promptu a ukládá
 * jako `Collection.contextLanguage`, proto jen z `TRANSLATION_LANGUAGES`;
 * cokoli jiného (i chybějící hlavičky a `*`) znamená češtinu.
 */
export function contextLanguageFromRequest(request: Request): TranslationLanguage {
  const fromLocale = primaryLanguage(request.headers.get('X-Locale'));
  if (isTranslationLanguage(fromLocale)) return fromLocale;
  const fromAccept = primaryLanguage(request.headers.get('Accept-Language')?.split(',')[0]);
  return isTranslationLanguage(fromAccept) ? fromAccept : 'cs';
}

/** Primární subtag jazykové značky: ` EN-us;q=0.9 ` → `en`. */
function primaryLanguage(tag: string | null | undefined): string | undefined {
  return tag?.split(';')[0]?.trim().toLowerCase().split('-')[0];
}
