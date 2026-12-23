export type ProcessingMode = 'transcribe+translate' | 'translate';

export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

// Tvar výsledku OCR je sdílený (zapisuje ho i packages/db) – žije v packages/shared.
export type { StructuredOcrResult } from '@ai-sedlacek/shared';
