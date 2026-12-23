import { describe, it, expect, vi } from 'vitest';
import { ocrJobDataForResume, parseOcrJobOptions } from '../lib/job-options';

vi.spyOn(console, 'warn').mockImplementation(() => {});

describe('parseOcrJobOptions (DAT-1)', () => {
  it('rozpozná regeneraci z jobData', () => {
    expect(parseOcrJobOptions(JSON.stringify({ regenerate: true }))).toEqual({ regenerate: true });
  });

  it('bez jobData nebo s jinou hodnotou je to běžné zpracování', () => {
    expect(parseOcrJobOptions(null)).toEqual({ regenerate: false });
    expect(parseOcrJobOptions(undefined)).toEqual({ regenerate: false });
    expect(parseOcrJobOptions('{}')).toEqual({ regenerate: false });
    expect(parseOcrJobOptions('{"regenerate":"true"}')).toEqual({ regenerate: false });
    expect(parseOcrJobOptions('null')).toEqual({ regenerate: false });
  });

  it('neplatný JSON job neshodí', () => {
    expect(parseOcrJobOptions('{nevalidní')).toEqual({ regenerate: false });
  });
});

describe('navázání OCR jobu po řízeném ukončení', () => {
  it('jobData pro navázání přečte zpět včetně regenerace', () => {
    const resume = { pageIds: ['p2', 'p3'], errors: ['Stránka p1: chyba'], creditShort: true };

    expect(parseOcrJobOptions(ocrJobDataForResume(true, resume))).toEqual({
      regenerate: true,
      resume,
    });
    expect(parseOcrJobOptions(ocrJobDataForResume(false, resume))).toEqual({
      regenerate: false,
      resume,
    });
  });

  it('poškozený stav navázání ignoruje (job poběží celý)', () => {
    expect(parseOcrJobOptions(JSON.stringify({ resume: { pageIds: 'p1' } }))).toEqual({
      regenerate: false,
    });
  });
});
