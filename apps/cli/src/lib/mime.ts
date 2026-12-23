import { detectImageFormat, type ImageFormat } from '@ai-sedlacek/shared/image-format';

/** Formáty, které server přijímá v POST /api/pages/upload. */
export type ImageMimeType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/tiff';

// GIF server při uploadu stránky nepřijímá (jen u importu z URL) – CLI ho
// proto odmítne rovnou, stejně jako nepodporovaný obsah.
const UPLOAD_MIME_TYPES: Record<ImageFormat, ImageMimeType | null> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  tiff: 'image/tiff',
  gif: null,
};

/**
 * MIME typ obrázku podle signatury (magic bytes) na začátku souboru.
 *
 * Signatury rozpoznává stejná funkce jako server (`detectImageFormat`
 * v packages/shared – tsup ji přibalí do `dist/bin.js`, publikovaný balíček na
 * workspace nezávisí). Přípona se záměrně nepoužívá: všechny podporované
 * formáty mají spolehlivou signaturu, takže soubor bez ní je poškozený nebo
 * v jiném formátu (např. HEIC přejmenovaný na .jpg) a server by ho stejně
 * nezpracoval. Vrací null pro nepodporovaný obsah.
 */
export function detectImageMimeType(buffer: Uint8Array): ImageMimeType | null {
  const format = detectImageFormat(buffer);
  return format ? UPLOAD_MIME_TYPES[format] : null;
}
