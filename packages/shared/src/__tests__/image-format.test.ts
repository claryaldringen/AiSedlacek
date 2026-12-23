import { describe, it, expect } from 'vitest';
import { detectImageFormat } from '../image-format';

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

const SAMPLES: [string, Uint8Array, ReturnType<typeof detectImageFormat>][] = [
  ['jpeg', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), 'jpeg'],
  ['jpeg – jen signatura', Uint8Array.from([0xff, 0xd8, 0xff]), 'jpeg'],
  ['png', Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), 'png'],
  ['webp', Uint8Array.from([...ascii('RIFF'), 0x24, 0, 0, 0, ...ascii('WEBPVP')]), 'webp'],
  ['tiff little-endian', Uint8Array.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00]), 'tiff'],
  ['tiff big-endian', Uint8Array.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x08]), 'tiff'],
  ['bigtiff little-endian', Uint8Array.from([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00]), 'tiff'],
  ['bigtiff big-endian', Uint8Array.from([0x4d, 0x4d, 0x00, 0x2b, 0x00, 0x08]), 'tiff'],
  ['gif87a', Uint8Array.from(ascii('GIF87a..')), 'gif'],
  ['gif89a', Uint8Array.from(ascii('GIF89a..')), 'gif'],
  ['prázdný vstup', new Uint8Array(), null],
  ['useknutý jpeg', Uint8Array.from([0xff, 0xd8]), null],
  ['useknutý png', Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]), null],
  ['RIFF bez WEBP (WAV)', Uint8Array.from([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WAVE')]), null],
  ['useknutý webp', Uint8Array.from([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEB')]), null],
  ['gif s neznámou verzí', Uint8Array.from(ascii('GIF90a..')), null],
  ['heic (ftyp)', Uint8Array.from([0, 0, 0, 0x18, ...ascii('ftypheic')]), null],
  ['svg', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), null],
  ['html', new TextEncoder().encode('<html><script>alert(1)</script></html>'), null],
  ['pdf', new TextEncoder().encode('%PDF-1.7'), null],
];

describe('detectImageFormat', () => {
  it.each(SAMPLES)('%s', (_name, bytes, expected) => {
    expect(detectImageFormat(bytes)).toBe(expected);
  });

  it('Buffer a Uint8Array nad stejnými daty dávají stejný výsledek', () => {
    for (const [, bytes, expected] of SAMPLES) {
      expect(detectImageFormat(Buffer.from(bytes))).toBe(expected);
    }
  });
});
