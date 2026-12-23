import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import {
  InvalidImageError,
  invalidImageMessage,
  validateImage,
  type ValidatedImage,
} from '@/lib/infrastructure/image-validation';
import { resolveUserId } from '@/lib/infrastructure/auth-utils';
import { getOwnedCollection } from '@/lib/infrastructure/authz';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { withSharpLimit } from '@/lib/infrastructure/sharp-limit';
import { readBodyLimited } from '@/lib/infrastructure/read-body';
import { getMaxFileSizeMb } from '@/lib/infrastructure/upload-limits';
import { findDuplicatePage, hashImage, ingestPage } from '@/lib/infrastructure/page-ingest';

const MAX_SIZE_MB = getMaxFileSizeMb();
// UI (ImportDialog) i CLI (`ais upload`) posílají po jednom souboru – víc souborů
// v jednom requestu jen zvětšuje, kolik paměti jeden request zabere.
const MAX_FILES_PER_REQUEST = 1;
// Jeden soubor + 1 MB na multipart hlavičky a pole collectionId
// (výchozí 20 MB soubor → 21 MiB = 22 020 096 B; Caddy `max_size` musí být aspoň tolik).
const MAX_REQUEST_BYTES = MAX_SIZE_MB * 1024 * 1024 * MAX_FILES_PER_REQUEST + 1024 * 1024;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await resolveUserId(request);
  if (auth.error) return auth.error;
  const { userId } = auth;

  // Route handlery v App Routeru nemají limit těla a formData() celý multipart
  // načte do paměti – větší tělo odmítnout dřív, než se celé načte.
  let formData: FormData;
  try {
    const body = await readBodyLimited(request, MAX_REQUEST_BYTES);
    if (body === null) {
      return NextResponse.json({ error: t('requestTooLarge') }, { status: 413 });
    }
    formData = await new Response(body as BodyInit, {
      headers: { 'content-type': request.headers.get('content-type') ?? '' },
    }).formData();
  } catch {
    return NextResponse.json({ error: t('invalidFormData') }, { status: 400 });
  }

  const collectionId = formData.get('collectionId');
  const resolvedCollectionId =
    typeof collectionId === 'string' && collectionId.trim() !== '' ? collectionId.trim() : null;

  // Verify collection ownership up front (covers both the create and the dedup
  // "move existing page" branch below) to prevent cross-tenant injection.
  if (resolvedCollectionId !== null && !(await getOwnedCollection(userId, resolvedCollectionId))) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  const files = formData.getAll('files');
  if (files.length > MAX_FILES_PER_REQUEST) {
    return NextResponse.json({ error: t('tooManyFiles') }, { status: 413 });
  }
  if (files.length === 0) {
    return NextResponse.json({ error: t('noFile') }, { status: 400 });
  }

  const created = [];
  const errors: { filename: string; error: string }[] = [];

  for (const entry of files) {
    if (!(entry instanceof Blob)) {
      errors.push({ filename: 'unknown', error: t('invalidFile') });
      continue;
    }

    const file = entry as File;
    // Client filename is kept for display only – it never reaches the disk.
    const filename = file.name ?? 'upload';

    if (file.size > MAX_SIZE_MB * 1024 * 1024) {
      errors.push({ filename, error: t('fileTooLarge', { max: MAX_SIZE_MB }) });
      continue;
    }

    try {
      const buffer = Buffer.from(await file.arrayBuffer());

      // Format is detected from the content, never from file.type (SEC-1).
      let image: ValidatedImage;
      try {
        image = await withSharpLimit(() => validateImage(buffer));
      } catch (err) {
        if (!(err instanceof InvalidImageError)) throw err;
        errors.push({ filename, error: invalidImageMessage(err, t) });
        continue;
      }

      const hash = hashImage(buffer);

      // Duplicita podle hashe jen v rámci uživatele; archivované stránky se nepočítají.
      const existing = await findDuplicatePage(userId, hash);
      if (existing) {
        // If assigning to a collection and existing page isn't in one, update it
        if (resolvedCollectionId && !existing.collectionId) {
          await prisma.page.update({
            where: { id: existing.id },
            data: { collectionId: resolvedCollectionId },
          });
        }
        errors.push({ filename, error: t('duplicateImage') });
        continue;
      }

      // Soubor, náhled, detekce prázdné stránky, `order` na konec svazku;
      // při chybě po sobě zapsané soubory uklidí.
      const page = await ingestPage({
        userId,
        collectionId: resolvedCollectionId,
        buffer,
        image,
        hash,
        filename,
      });

      created.push(page);
    } catch (err) {
      // Detail (cesty na disku, chyby Prismy) jen do logu, ne klientovi.
      console.error('[pages/upload] Upload selhal:', err);
      errors.push({ filename, error: t('serverError') });
    }
  }

  return NextResponse.json({ pages: created, errors }, { status: 201 });
}
