/**
 * Průběh OCR jobu v procentech. Počet hotových stránek v DB zůstává během
 * dávky na nule, jemnější průběh nese `currentStep` workeru ve tvaru
 * „Dávka M/N … (X%)“: celkem = (hotové dávky + podíl rozpracované) / počet dávek.
 * Bez takového kroku platí `progress` z API.
 */
export function jobProgressPercent(
  currentStep: string | null | undefined,
  progress: number | null | undefined,
): number | undefined {
  const batchMatch = currentStep?.match(/Dávka (\d+)\/(\d+)/);
  const pctMatch = currentStep?.match(/\((\d+)%\)/);
  if (batchMatch && pctMatch) {
    const batchNum = parseInt(batchMatch[1]!, 10);
    const batchTotal = parseInt(batchMatch[2]!, 10);
    const tokenPct = parseInt(pctMatch[1]!, 10);
    if (batchTotal > 0) {
      const percent = Math.round(((batchNum - 1 + tokenPct / 100) / batchTotal) * 100);
      return Math.max(0, Math.min(100, percent));
    }
  }
  return typeof progress === 'number' ? progress : undefined;
}

/**
 * Kolik nově dokončených stránek se ještě obnovuje jednotlivě
 * (`GET /api/pages/:id`). Nad tento počet – typicky po znovupřipojení
 * k rozběhnutému jobu – se místo N požadavků jednou načte celý seznam.
 */
export const MAX_SINGLE_PAGE_REFRESHES = 3;

/** ID z `finished`, která ještě nejsou v `seen`; rovnou je do `seen` přidá. */
export function takeNewIds(seen: Set<string>, finished: readonly string[]): string[] {
  const fresh: string[] = [];
  for (const id of finished) {
    if (!seen.has(id)) {
      seen.add(id);
      fresh.push(id);
    }
  }
  return fresh;
}
