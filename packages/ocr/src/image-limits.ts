import sharp, { type Sharp, type SharpOptions } from 'sharp';

/**
 * Limity sharp pro obrázky od uživatelů – jediný zdroj pro web (validace
 * uploadu, náhledy, detekce prázdné stránky) i přípravu obrázku pro Claude API.
 * Samostatný vstup `@ai-sedlacek/ocr/image-limits`: web si bere jen limity,
 * ne celé OCR s klientem Anthropic.
 */

/**
 * Horní mez šířka × výška pro každé volání sharp nad daty od uživatele (SEC-13).
 * Výchozí limit sharp (~268 Mpx) dovolí malému, dobře komprimovatelnému PNG/TIFF
 * rozbalit se při dekódování na ~1 GB – dekompresní bomba pro webový proces,
 * který PM2 restartuje na 500 MB. 100 Mpx pořád pokryje velkoformátové skeny
 * rukopisů (A3 v 600 dpi ≈ 70 Mpx, 10 000 × 10 000 px) a nejhorší případ plného
 * dekódování (nestreamovatelný vstup, 4 B/px) drží na ~400 MB. Uploady navíc
 * omezuje MAX_FILE_SIZE_MB, takže běžné JPEGy zůstávají hluboko pod limitem.
 */
export const MAX_INPUT_PIXELS = 100_000_000;

/**
 * Volby sharp pro nedůvěryhodný vstup. `limitInputPixels` se kontroluje
 * z hlavičky ještě před dekódováním. `failOn: 'error'` odmítne useknutá
 * a poškozená data, ale snese pouhá varování dekodéru, která vyvolává výstup
 * skutečných skenerů – výchozí 'warning' by odmítl sken, který upload přijal
 * (stránka by šla nahrát, ale OCR by na ní vždy selhalo). Upload i OCR proto
 * musí používat stejné volby.
 */
export function untrustedSharpOptions(
  limitInputPixels: number = MAX_INPUT_PIXELS,
): SharpOptions & { limitInputPixels: number; failOn: 'error' } {
  return { limitInputPixels, failOn: 'error' };
}

/**
 * Instance sharp pro nedůvěryhodný vstup – používej ji pro KAŽDÉ volání sharp
 * nad daty od uživatele (uploady, uložené soubory).
 */
export function sharpForUntrustedInput(input: Buffer, limitInputPixels?: number): Sharp {
  return sharp(input, untrustedSharpOptions(limitInputPixels));
}
