/**
 * Detekce formátu obrázku podle signatury (magic bytes) – jediná implementace
 * pro server (validace uploadu) i CLI (`ais upload`).
 *
 * Čistá funkce nad `Uint8Array` bez závislostí a bez Node API: CLI se vydává
 * samostatně na npm a tsup mu tenhle soubor přibalí do `dist/bin.js` (vstup
 * `@ai-sedlacek/shared/image-format`), takže sem nepatří nic, co by do
 * publikovaného balíčku nemělo jít.
 */

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'tiff' | 'gif';

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((b, i) => bytes[offset + i] === b);
}

const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];
// Klasický TIFF (II*\0, MM\0*) a BigTIFF (II+\0, MM\0+).
const TIFF = [
  [0x49, 0x49, 0x2a, 0x00],
  [0x4d, 0x4d, 0x00, 0x2a],
  [0x49, 0x49, 0x2b, 0x00],
  [0x4d, 0x4d, 0x00, 0x2b],
];
// GIF87a, GIF89a
const GIF = [
  [0x47, 0x49, 0x46, 0x38, 0x37, 0x61],
  [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
];

/**
 * Formát obrázku podle začátku souboru, nebo null. Přípona, `File.type` ani
 * Content-Type se nepoužívají – všechny podporované formáty mají spolehlivou
 * signaturu. Server ji kontroluje dřív, než soubor dostane sharp, aby libvips
 * neparsoval nic jiného (SVG, PDF, HEIF…).
 */
export function detectImageFormat(bytes: Uint8Array): ImageFormat | null {
  if (startsWith(bytes, JPEG)) return 'jpeg';
  if (startsWith(bytes, PNG)) return 'png';
  // RIFF....WEBP
  if (startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8)) return 'webp';
  if (TIFF.some((signature) => startsWith(bytes, signature))) return 'tiff';
  if (GIF.some((signature) => startsWith(bytes, signature))) return 'gif';
  return null;
}
