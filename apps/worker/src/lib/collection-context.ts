/**
 * Podmíněný zápis kontextu svazku z jobu.
 */

import { prisma } from '@ai-sedlacek/db';
import { JobError } from './job-error';

/** Uživatel kontext svazku během běhu jobu ručně upravil – výsledek se neuloží. */
export const COLLECTION_CONTEXT_CHANGED_MESSAGE =
  'Kontext svazku byl mezitím ručně upraven – výsledek se neuložil, ruční úprava zůstala. ' +
  'Spusťte akci znovu.';

/** Strukturovaná metadata svazku, která job smí doplnit. */
export interface CollectionMetadata {
  title?: string;
  author?: string;
  yearFrom?: number;
  yearTo?: number;
  librarySignature?: string;
  abstract?: string;
}

const METADATA_FIELDS = [
  'title',
  'author',
  'yearFrom',
  'yearTo',
  'librarySignature',
  'abstract',
] as const;

function isEmpty(value: unknown): boolean {
  return (
    value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
  );
}

/**
 * Přepíše kontext svazku výstupem jobu – jen pokud kontext v DB pořád odpovídá
 * stavu, ze kterého job vycházel (`baseContext`). Kontext svazku nemá historii
 * verzí a job běží minuty: nepodmíněný zápis by ruční úpravu z té doby nenávratně
 * přepsal. Podmínku vyhodnotí Postgres při zápisu (`updateMany where context`).
 *
 * Metadata se doplňují jen do polí, která jsou v DB v okamžiku zápisu prázdná –
 * ručně vyplněný název, autor, roky apod. se nepřepisují.
 *
 * Při konfliktu se nic nezapíše; zaplacený výstup jde do logu workeru (jinde se
 * neuchová), aby ho šlo dohledat.
 *
 * @throws JobError s `COLLECTION_CONTEXT_CHANGED_MESSAGE`, pokud se kontext změnil
 */
export async function saveCollectionContext(params: {
  jobId: string;
  collectionId: string;
  baseContext: string;
  context: string;
  contextLanguage: string;
  metadata?: CollectionMetadata | null;
}): Promise<void> {
  const { jobId, collectionId, baseContext, context, contextLanguage, metadata } = params;

  const saved = await prisma.$transaction(async (tx) => {
    const data: Record<string, unknown> = { context, contextLanguage };
    if (metadata) {
      const current = await tx.collection.findUnique({
        where: { id: collectionId },
        select: {
          title: true,
          author: true,
          yearFrom: true,
          yearTo: true,
          librarySignature: true,
          abstract: true,
        },
      });
      for (const field of METADATA_FIELDS) {
        const value = metadata[field];
        if (value && current && isEmpty(current[field])) data[field] = value;
      }
    }
    const { count } = await tx.collection.updateMany({
      where: { id: collectionId, context: baseContext },
      data,
    });
    return count > 0;
  });

  if (!saved) {
    console.warn(
      `[Worker] Collection ${collectionId} context changed during job ${jobId} – paid output not saved:`,
      // Jen rozsah – obsah dokumentů se podle pravidel projektu neloguje.
      JSON.stringify({ jobId, collectionId, contextLanguage, contextLength: context.length }),
    );
    throw new JobError('context_changed', COLLECTION_CONTEXT_CHANGED_MESSAGE);
  }
}
