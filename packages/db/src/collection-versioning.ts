import type { Prisma } from '@prisma/client';

/**
 * Verzování kontextu svazku (`Collection.context`) – obdoba `DocumentVersion`.
 *
 * Verze nese stav PŘED změnou (text, jazyk, zdrojové URL) a `source` říká, jaká
 * změna ho nahradila. Jediná cesta, kterou se smí kontext svazku přepsat, je
 * `writeCollectionContext` – volá ji web i worker, vždy uvnitř transakce.
 */

/** Změna, která uložený stav nahradila (styl hodnot jako `DocumentVersion.source`). */
export const COLLECTION_VERSION_SOURCES = [
  'manual_edit',
  'ai_generate',
  'ai_import',
  'ai_translate',
  'restore',
] as const;

export type CollectionVersionSource = (typeof COLLECTION_VERSION_SOURCES)[number];

/** Pole svazku, která se zapisují spolu s kontextem (jazyk, URL, metadata, sdílení…). */
export type CollectionContextExtraData = Omit<
  Prisma.CollectionUncheckedUpdateManyInput,
  'id' | 'userId' | 'context'
>;

export interface WriteCollectionContextParams {
  collectionId: string;
  /** Nový text kontextu. */
  context: string;
  source: CollectionVersionSource;
  /** Model, který nový text vytvořil (jen AI změny). */
  model?: string | null;
  /**
   * Podmíněný zápis: kontext se přepíše, jen když je v DB pořád tento text
   * (worker – ruční úprava během jobu má přednost). Bez hodnoty se přepíše vždy.
   */
  expectedContext?: string;
  /** Další pole zapsaná stejným UPDATE (např. `contextLanguage`, `contextUrls`). */
  data?: CollectionContextExtraData;
  /**
   * Při shodném textu nezapisovat vůbec nic, ani `data` (obnovení verze: jazyk
   * a URL by se jinak přepsaly bez záznamu v historii).
   */
  skipWhenUnchanged?: boolean;
}

export interface WriteCollectionContextResult {
  /** `false` = svazek neexistuje nebo neplatí `expectedContext` – nic se nezapsalo. */
  updated: boolean;
  /** Vznikla verze s předchozím stavem (text se změnil a předchozí nebyl prázdný). */
  versionCreated: boolean;
}

const MAX_ATTEMPTS = 5;

/**
 * Přepíše kontext svazku a ve stejné transakci uloží předchozí stav jako verzi.
 *
 * - Zápis je podmíněný textem, který jsme právě přečetli (`updateMany where
 *   context`): uložená verze je tak přesně ten stav, který UPDATE nahradil, a dva
 *   souběžné zápisy nemohou uložit tutéž verzi dvakrát ani jednu vynechat.
 *   Kdo podmínku nesplní (někdo mezitím zapsal), přečte stav znovu a zkusí to
 *   znovu; s `expectedContext` místo toho skončí s `updated: false`.
 * - Verze vzniká až po úspěšném UPDATE – ten drží zámek řádku svazku do konce
 *   transakce, takže čísla verzí jednoho svazku přiděluje vždy jen jeden zapisovatel.
 * - Verze nevzniká, když se text nemění (ostatní pole z `data` se zapíšou) ani
 *   když byl předchozí kontext prázdný (není co obnovovat).
 *
 * Volat uvnitř `prisma.$transaction` (výchozí izolace READ COMMITTED), ideálně
 * obalené `withCollectionVersionRetry`.
 */
export async function writeCollectionContext(
  tx: Prisma.TransactionClient,
  params: WriteCollectionContextParams,
): Promise<WriteCollectionContextResult> {
  const { collectionId, context, source, model, expectedContext, data, skipWhenUnchanged } = params;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const previous = await tx.collection.findUnique({
      where: { id: collectionId },
      select: { context: true, contextLanguage: true, contextUrls: true },
    });
    if (!previous) return { updated: false, versionCreated: false };
    if (expectedContext !== undefined && previous.context !== expectedContext) {
      return { updated: false, versionCreated: false };
    }
    if (skipWhenUnchanged && previous.context === context) {
      return { updated: true, versionCreated: false };
    }

    const { count } = await tx.collection.updateMany({
      where: { id: collectionId, context: previous.context },
      data: { ...data, context },
    });
    if (count === 0) {
      // Někdo kontext mezitím přepsal. Podmíněný zápis tím končí, ostatní
      // přečtou nový stav (jeho verzi uloží místo té zastaralé).
      if (expectedContext !== undefined) return { updated: false, versionCreated: false };
      continue;
    }

    if (previous.context === context || previous.context.trim() === '') {
      return { updated: true, versionCreated: false };
    }

    const last = await tx.collectionVersion.findFirst({
      where: { collectionId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    await tx.collectionVersion.create({
      data: {
        collectionId,
        version: (last?.version ?? 0) + 1,
        content: previous.context,
        contextLanguage: previous.contextLanguage,
        contextUrls: previous.contextUrls,
        source,
        model: model ?? null,
      },
    });
    return { updated: true, versionCreated: true };
  }

  throw new Error(`Kontext svazku ${collectionId} se nepodařilo zapsat – opakovaný souběžný zápis`);
}

/** Kolize `@@unique([collectionId, version])` (P2002) – ne jiná unikátní pole (slug). */
export function isCollectionVersionCollision(e: unknown): boolean {
  if (typeof e !== 'object' || e === null || !('code' in e)) return false;
  if ((e as { code: unknown }).code !== 'P2002') return false;
  const meta = (e as { meta?: { target?: unknown; modelName?: unknown } }).meta;
  if (meta?.modelName === 'CollectionVersion') return true;
  const target = meta?.target;
  if (Array.isArray(target)) return target.includes('version');
  return typeof target === 'string' && target.includes('CollectionVersion');
}

/**
 * Spustí transakci se zápisem kontextu a při kolizi čísla verze ji celou zopakuje
 * (jako `createVersion` u dokumentů; v Postgresu kolize transakci zneplatní, takže
 * opakovat jde jen celou). `run` proto musí být bez vedlejších účinků mimo DB.
 */
export async function withCollectionVersionRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (isCollectionVersionCollision(e) && attempt < MAX_ATTEMPTS - 1) continue;
      throw e;
    }
  }
}
