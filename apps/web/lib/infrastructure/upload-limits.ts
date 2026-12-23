/**
 * Limit velikosti nahrávaného souboru (env `MAX_FILE_SIZE_MB`, výchozí 20).
 *
 * Jediné místo, kde se proměnná čte: holé `parseInt` dalo u nečíselné hodnoty
 * `NaN` a porovnání `velikost > NaN` je vždy false – překlep v env tak limit
 * potichu vypnul. Neplatná, nulová nebo záporná hodnota = výchozí limit.
 */
export const DEFAULT_MAX_FILE_SIZE_MB = 20;

export function getMaxFileSizeMb(): number {
  const raw = (process.env['MAX_FILE_SIZE_MB'] ?? '').trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_MAX_FILE_SIZE_MB;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_FILE_SIZE_MB;
}

export function getMaxFileSizeBytes(): number {
  return getMaxFileSizeMb() * 1024 * 1024;
}
