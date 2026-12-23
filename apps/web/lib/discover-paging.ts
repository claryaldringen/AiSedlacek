/**
 * Stránkování hledání sousedních stránek v ImportDialogu („N stran před / po“).
 * Server (`/api/pages/discover-urls`) přeskočí prvních `offset` nalezených
 * stránek v daném směru a na konci úspěšného běhu pošle událost `has_more`
 * s celkovým počtem (`offset` pro příští dávku) a příznakem, zda jich je víc.
 */
export interface DiscoverRun {
  /** Offset, se kterým byl požadavek odeslán. */
  offset: number;
  /** Počet stránek, které v tomto běhu dorazily (událost `found`). */
  found: number;
  /** Stream dočten do konce bez chyby a bez přerušení uživatelem. */
  completed: boolean;
  /** Hodnoty z události `has_more` pro hledaný směr; null = událost nedorazila. */
  serverTotal: number | null;
  serverHasMore: boolean | null;
}

export interface DiscoverPaging {
  offset: number;
  exhausted: boolean;
}

/**
 * Offset a vyčerpanost směru po jednom běhu – jediné místo, kde se offset posouvá
 * (dřív ho posunula událost `has_more` a podruhé úklid po běhu, takže se dávky
 * přeskakovaly).
 *
 * - Přerušený nebo neúspěšný běh (Stop, chyba sítě/serveru) směr nikdy neoznačí
 *   za vyčerpaný; offset se posune jen o stránky, které opravdu dorazily.
 * - Dokončený běh se řídí serverem: ten zná skutečný limit dávky (omezuje ho),
 *   takže porovnání „nalezeno < požadováno“ by směr vyčerpalo předčasně.
 * - Dokončený běh bez `has_more` (adresa bez rozpoznatelného číslování) je
 *   vyčerpaný, jen když nic nenašel.
 */
export function nextDiscoverPaging(run: DiscoverRun): DiscoverPaging {
  const fallbackOffset = run.offset + run.found;
  if (!run.completed) return { offset: fallbackOffset, exhausted: false };
  if (run.serverHasMore === null) {
    return { offset: run.serverTotal ?? fallbackOffset, exhausted: run.found === 0 };
  }
  return {
    // Server nikdy nevrací offset zpět; menší hodnota by znamenala opakování dávky.
    offset: Math.max(run.serverTotal ?? fallbackOffset, run.offset),
    exhausted: !run.serverHasMore,
  };
}
