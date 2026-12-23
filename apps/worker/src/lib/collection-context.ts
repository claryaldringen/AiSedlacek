/**
 * Podmíněný zápis kontextu svazku z jobu.
 */

import { prisma } from '@ai-sedlacek/db';
import {
  withCollectionVersionRetry,
  writeCollectionContext,
  type CollectionContextExtraData,
  type CollectionVersionSource,
} from '@ai-sedlacek/db/collection-versioning';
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

function isEmpty(value: unknown): boolean {
  return (
    value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
  );
}

/**
 * Přepíše kontext svazku výstupem jobu – jen pokud kontext v DB pořád odpovídá
 * stavu, ze kterého job vycházel (`baseContext`). Job běží minuty: ruční úprava
 * z té doby má přednost a výstup jobu se neuloží. Podmínku vyhodnotí Postgres při
 * zápisu (`writeCollectionContext` s `expectedContext`).
 *
 * Předchozí kontext se ve stejné transakci uloží jako verze (`CollectionVersion`)
 * – jen když zápis opravdu proběhl.
 *
 * Metadata se doplňují jen do polí, která jsou v DB v okamžiku zápisu prázdná –
 * ručně vyplněný název, autor, roky apod. se nepřepisují (a neverzují se).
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
  /** Změna pro historii verzí: generování z přepisů, nebo překlad kontextu. */
  source: Extract<CollectionVersionSource, 'ai_generate' | 'ai_translate'>;
  /** Model, který text vytvořil. */
  model?: string | null;
  metadata?: CollectionMetadata | null;
}): Promise<void> {
  const { jobId, collectionId, baseContext, context, contextLanguage, source, model, metadata } =
    params;

  const saved = await withCollectionVersionRetry(() =>
    prisma.$transaction(async (tx) => {
      const data: CollectionContextExtraData = { contextLanguage };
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
        if (current) {
          if (metadata.title && isEmpty(current.title)) data.title = metadata.title;
          if (metadata.author && isEmpty(current.author)) data.author = metadata.author;
          if (metadata.yearFrom && isEmpty(current.yearFrom)) data.yearFrom = metadata.yearFrom;
          if (metadata.yearTo && isEmpty(current.yearTo)) data.yearTo = metadata.yearTo;
          if (metadata.librarySignature && isEmpty(current.librarySignature)) {
            data.librarySignature = metadata.librarySignature;
          }
          if (metadata.abstract && isEmpty(current.abstract)) data.abstract = metadata.abstract;
        }
      }
      const { updated } = await writeCollectionContext(tx, {
        collectionId,
        context,
        source,
        model,
        expectedContext: baseContext,
        data,
      });
      return updated;
    }),
  );

  if (!saved) {
    console.warn(
      `[Worker] Collection ${collectionId} context changed during job ${jobId} – paid output not saved:`,
      // Jen rozsah – obsah dokumentů se podle pravidel projektu neloguje.
      JSON.stringify({ jobId, collectionId, contextLanguage, contextLength: context.length }),
    );
    throw new JobError('context_changed', COLLECTION_CONTEXT_CHANGED_MESSAGE);
  }
}
