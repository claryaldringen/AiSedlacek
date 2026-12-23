import crypto from 'crypto';
import type { Page } from '@prisma/client';
import { prisma } from './db';
import { getStorage, storageKeyFromImageUrl } from '@/lib/adapters/storage';
import { saveThumbnail } from './thumbnails';
import { isBlankPage } from './blank-detection';
import { withSharpLimit } from './sharp-limit';
import type { ValidatedImage } from './image-validation';

/**
 * Společný ingest stránky pro všechny tři vstupy (multipart upload, import z URL
 * v UI, `ais upload <url>`): dedup, uložení souboru a náhledu, detekce prázdné
 * stránky a založení `Page` s pořadím ve svazku. Dřív měla každá routa vlastní
 * kopii a rozcházely se (CLI import nenastavoval `order` ani `blank`).
 */

/** Třída advisory zámku pro přidělení `order` (billing používá 727_001). */
const PAGE_ORDER_LOCK_CLASS = 727_002;

export function hashImage(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Stránka téhož uživatele se stejným obrázkem. Archivované („smazané“) stránky
 * se nepočítají – uživatel je nevidí, takže by dostal „duplikát“ odkazující na
 * nic a stejný sken by už nikdy nenahrál.
 */
export async function findDuplicatePage(
  userId: string,
  hash: string,
): Promise<{ id: string; collectionId: string | null } | null> {
  return prisma.page.findFirst({
    where: { hash, userId, status: { not: 'archived' } },
    select: { id: true, collectionId: true },
  });
}

export interface IngestPageInput {
  userId: string;
  /** Svazek už ověřený přes `getOwnedCollection`, nebo null. */
  collectionId: string | null;
  buffer: Buffer;
  /** Výsledek `validateImage(buffer)`. */
  image: ValidatedImage;
  hash: string;
  /** Jen zobrazované jméno – soubor na disku je vždy `<uuid>.<přípona>`. */
  filename: string;
  displayName?: string;
}

/**
 * Uloží obrázek a náhled a založí stránku.
 *
 * - Každá stránka má vlastní soubor – soubory se mezi stránkami nesdílejí
 *   (sdílení podle hashe napříč uživateli mělo okno, kdy vlastník smazal soubor
 *   pod právě vznikající cizí stránkou).
 * - `order` ve svazku = max + 1, přidělené v transakci pod zámkem svazku, takže
 *   souběžné uploady do jednoho svazku nedostanou stejné pořadí.
 * - Když cokoli selže, soubory zapsané touto žádostí se smažou (jinak by na
 *   disku zůstaly osiřelé).
 */
export async function ingestPage(input: IngestPageInput): Promise<Page> {
  const { userId, collectionId, buffer, image, hash, filename, displayName } = input;
  const storage = getStorage();
  const writtenUrls: string[] = [];

  try {
    const imageUrl = (await storage.upload(buffer, image.extension)).url;
    writtenUrls.push(imageUrl);
    const thumbnailUrl = await saveThumbnail(image.thumbnail);
    writtenUrls.push(thumbnailUrl);

    // Prázdná stránka (pergamen bez písma) se nezpracovává.
    const detectedBlank = await withSharpLimit(() => isBlankPage(buffer));

    const data = {
      userId,
      collectionId,
      filename,
      ...(displayName !== undefined ? { displayName } : {}),
      hash,
      imageUrl,
      thumbnailUrl,
      status: detectedBlank ? 'blank' : 'pending',
      mimeType: image.mimeType,
      fileSize: buffer.length,
      width: image.width,
      height: image.height,
    };

    if (collectionId === null) {
      return await prisma.page.create({ data });
    }

    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAGE_ORDER_LOCK_CLASS}::int, hashtext(${collectionId}))`;
      const max = await tx.page.aggregate({ where: { collectionId }, _max: { order: true } });
      return tx.page.create({ data: { ...data, order: (max._max.order ?? -1) + 1 } });
    });
  } catch (err) {
    await Promise.all(
      writtenUrls.map((url) =>
        storage.delete(storageKeyFromImageUrl(url)).catch((cleanupErr: unknown) => {
          console.error('[page-ingest] Osiřelý soubor se nepodařilo smazat:', url, cleanupErr);
        }),
      ),
    );
    throw err;
  }
}
