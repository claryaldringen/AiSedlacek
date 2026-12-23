import { cleanFilename } from './filename';

/**
 * Název stránky pro veřejné zobrazení: vlastní název, jinak název souboru bez
 * úložného prefixu (`<uuid>-`), jinak lokalizovaný fallback.
 */
export function pageDisplayName(
  page: { displayName?: string | null; filename?: string | null },
  fallback: string,
): string {
  const custom = page.displayName?.trim();
  if (custom) return custom;
  const fromFile = cleanFilename(page.filename ?? '').trim();
  return fromFile || fallback;
}
