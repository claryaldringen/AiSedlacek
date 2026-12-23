/**
 * Volby OCR jobu z `ProcessingJob.jobData`.
 */

export interface OcrJobOptions {
  /** Přegenerovat i stránky s existujícím dokumentem (DAT-1). */
  regenerate: boolean;
  /**
   * Návrat do fronty při řízeném ukončení workeru: stránky, které předchozí běh
   * ještě neposlal do modelu, a jeho dosavadní chyby. Nový běh zpracuje jen ty
   * – stránky, které už selhaly po zaplaceném volání, znovu neposílá.
   */
  resume?: OcrJobResume;
}

export interface OcrJobResume {
  pageIds: string[];
  errors: string[];
  creditShort: boolean;
}

/** Nejvýš tolik chyb předchozího běhu se přenáší v `jobData`. */
const MAX_RESUME_ERRORS = 500;

/** `jobData` OCR jobu vráceného do fronty řízeným ukončením. */
export function ocrJobDataForResume(regenerate: boolean, resume: OcrJobResume): string {
  return JSON.stringify({
    ...(regenerate ? { regenerate: true } : {}),
    resume: { ...resume, errors: resume.errors.slice(-MAX_RESUME_ERRORS) },
  });
}

function parseResume(value: unknown): OcrJobResume | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { pageIds, errors, creditShort } = value as Record<string, unknown>;
  if (!Array.isArray(pageIds) || !pageIds.every((id) => typeof id === 'string')) return undefined;
  return {
    pageIds: pageIds as string[],
    errors: Array.isArray(errors) ? errors.filter((e): e is string => typeof e === 'string') : [],
    creditShort: creditShort === true,
  };
}

/**
 * Kontrakt s webem: OCR job (`type: 'ocr'`) může mít
 * `jobData = JSON.stringify({ regenerate: true })`. Chybějící nebo neplatný
 * `jobData` znamená běžné zpracování.
 */
export function parseOcrJobOptions(jobData: string | null | undefined): OcrJobOptions {
  if (!jobData) return { regenerate: false };
  try {
    const parsed = JSON.parse(jobData) as unknown;
    const regenerate =
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { regenerate?: unknown }).regenerate === true;
    const resume =
      typeof parsed === 'object' && parsed !== null
        ? parseResume((parsed as { resume?: unknown }).resume)
        : undefined;
    return { regenerate, ...(resume ? { resume } : {}) };
  } catch {
    console.warn('[Worker] Ignoring invalid OCR jobData:', jobData.slice(0, 100));
    return { regenerate: false };
  }
}
