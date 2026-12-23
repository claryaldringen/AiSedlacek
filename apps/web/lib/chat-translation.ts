/**
 * Překlad, který dostane chat nad dokumentem – tentýž, který má uživatel
 * zobrazený a do kterého se zapíše návrh `<update field="translation">`.
 *
 * Klient posílá jazyk zobrazeného překladu; platí jen jazyk, který dokument
 * opravdu má. Jinak (starší klient, překlad mezitím zmizel) překlad v jazyce
 * rozhraní z požadavku a nakonec nejstarší překlad dokumentu – `translations`
 * proto musí být seřazené od nejstaršího, ať je výběr vždy stejný.
 */
export function chatTranslation<T extends { language: string }>(
  translations: readonly T[],
  requestedLanguage: unknown,
  locale: string,
): T | undefined {
  if (typeof requestedLanguage === 'string') {
    const requested = translations.find((tr) => tr.language === requestedLanguage);
    if (requested) return requested;
  }
  return translations.find((tr) => tr.language === locale) ?? translations[0];
}
