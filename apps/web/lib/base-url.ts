/** Produkční doména – fallback, když chybí `NEXTAUTH_URL` (např. při buildu). */
export const DEFAULT_BASE_URL = 'https://aisedlacek.com';

/**
 * Veřejná adresa aplikace bez koncového lomítka – pro sitemap, robots, kanonické
 * odkazy, `metadataBase` a JSON-LD. Jediné místo s fallbackem domény.
 */
export function getBaseUrl(): string {
  const raw = (process.env['NEXTAUTH_URL'] ?? '').trim();
  if (!raw) return DEFAULT_BASE_URL;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_BASE_URL;
    return (url.origin + url.pathname).replace(/\/+$/, '');
  } catch {
    return DEFAULT_BASE_URL;
  }
}
