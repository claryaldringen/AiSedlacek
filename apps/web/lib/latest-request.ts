/**
 * Ochrana proti zastaralé odpovědi: platí jen naposledy zahájený požadavek.
 * Rychlé přepnutí svazků A → B nesmí skončit tím, že pozdní odpověď A přepíše
 * seznam stránek B. Každé `begin()` přeruší předchozí rozpracovaný požadavek.
 */
export interface RequestTicket {
  /** Pro `fetch` – při dalším `begin()` se požadavek přeruší. */
  signal: AbortSignal;
  /** Je tohle pořád poslední zahájený požadavek (výsledek se smí zapsat)? */
  isCurrent: () => boolean;
}

export class LatestRequest {
  private seq = 0;
  private controller: AbortController | null = null;

  begin(): RequestTicket {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const seq = ++this.seq;
    return { signal: controller.signal, isCurrent: () => seq === this.seq };
  }

  /** Zneplatní rozpracovaný požadavek (odpojení komponenty). */
  cancel(): void {
    this.controller?.abort();
    this.controller = null;
    this.seq++;
  }
}
