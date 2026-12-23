import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { MAX_INPUT_PIXELS, sharpForUntrustedInput, untrustedSharpOptions } from '../image-limits';
import * as ocr from '../index';

async function png(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#e8dcc0' } })
    .png()
    .toBuffer();
}

describe('limity sharp pro nedůvěryhodný vstup', () => {
  it('limit je 100 Mpx – pokryje A3 v 600 dpi, ale ne 12 000 × 12 000 px', () => {
    expect(MAX_INPUT_PIXELS).toBe(100_000_000);
    expect(7_016 * 9_921).toBeLessThan(MAX_INPUT_PIXELS);
    expect(12_000 * 12_000).toBeGreaterThan(MAX_INPUT_PIXELS);
  });

  it('volby nesou limit pixelů a failOn error; limit jde přepsat', () => {
    expect(untrustedSharpOptions()).toEqual({
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: 'error',
    });
    expect(untrustedSharpOptions(5000)).toEqual({ limitInputPixels: 5000, failOn: 'error' });
  });

  it('sharpForUntrustedInput odmítne obrázek nad limitem už z hlavičky', async () => {
    const image = await png(100, 100);
    await expect(sharpForUntrustedInput(image).metadata()).resolves.toMatchObject({
      width: 100,
      height: 100,
    });
    await expect(sharpForUntrustedInput(image, 5000).metadata()).rejects.toThrow(/pixel limit/i);
  });

  it('hlavní vstup balíčku vyváží tutéž konstantu (jeden zdroj)', () => {
    expect(ocr.MAX_INPUT_PIXELS).toBe(MAX_INPUT_PIXELS);
    expect(ocr.sharpForUntrustedInput).toBe(sharpForUntrustedInput);
  });
});
