/**
 * Nastavení sharp (libvips) pro dlouho běžící worker.
 */

import sharp from 'sharp';

/**
 * Počet vláken libvips na jednu operaci. Worker zpracovává až 5 jobů souběžně
 * a přípravu obrázku brzdí volání modelu, ne CPU – jedno vlákno na operaci drží
 * nižší špičku paměti a nebere jádra ostatním aplikacím na sdíleném VPS.
 */
export const SHARP_CONCURRENCY = 1;

/**
 * Vypne cache libvips (worker každý obrázek čte jednou – cache by jen držela
 * paměť po 100Mpx skenech) a omezí počet vláken. Instance sharp je sdílená
 * s `packages/ocr` (jedna instalace v monorepu), nastavení platí i pro
 * `prepareImage`.
 */
export function configureSharp(): void {
  sharp.cache(false);
  sharp.concurrency(SHARP_CONCURRENCY);
}
