/**
 * Zobrazované jméno stránky. Starší nahrávky mají ve `filename` prefix
 * `<uuid>-` (jméno souboru na disku); novější nesou původní jméno od uživatele.
 */

const UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-(?=.)/i;

/**
 * Odstraní jen skutečný UUID prefix. Jméno začínající hexadecimálními znaky
 * a pomlčkami (např. datum `1420-02-15-listina.jpg`) zůstane celé.
 */
export function cleanFilename(raw: string): string {
  return raw.replace(UUID_PREFIX, '');
}

/** Jméno stránky v mřížce, seznamu a při řazení: vlastní název, jinak očištěné jméno souboru. */
export function pageName(page: { filename: string; displayName?: string | null }): string {
  return page.displayName || cleanFilename(page.filename);
}
