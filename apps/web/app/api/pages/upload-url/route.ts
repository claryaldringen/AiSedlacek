import { NextRequest, NextResponse } from 'next/server';
import {
  InvalidImageError,
  invalidImageMessage,
  validateImage,
  type ValidatedImage,
} from '@/lib/infrastructure/image-validation';
import { resolveUserId } from '@/lib/infrastructure/auth-utils';
import { getOwnedCollection } from '@/lib/infrastructure/authz';
import { safeFetch, readBodyWithLimit, UnsafeUrlError } from '@/lib/infrastructure/safe-fetch';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { withSharpLimit } from '@/lib/infrastructure/sharp-limit';
import { bodyErrorResponse, readJsonBody } from '@/lib/infrastructure/read-body';
import { getMaxFileSizeMb } from '@/lib/infrastructure/upload-limits';
import { findDuplicatePage, hashImage, ingestPage } from '@/lib/infrastructure/page-ingest';

const MAX_SIZE_MB = getMaxFileSizeMb();
const MAX_SIZE = MAX_SIZE_MB * 1024 * 1024;
// URL se stahují sekvenčně v jednom requestu (každá až 30 s a 20 MB) – strop
// drží délku requestu i počet dekódování obrázků v rozumných mezích. CLI ≥ 0.2.0
// posílá po 50; staré CLI posílá všechny URL najednou – 200 ho u běžných svazků
// nerozbije.
const MAX_URLS_PER_REQUEST = 200;
// Tělo je jen seznam URL – 1 MiB stačí i na 200 velmi dlouhých adres.
const MAX_BODY_BYTES = 1024 * 1024;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await resolveUserId(request);
  if (auth.error) return auth.error;
  const { userId } = auth;

  const parsedBody = await readJsonBody(request, MAX_BODY_BYTES);
  if (!parsedBody.ok) return bodyErrorResponse(parsedBody.error, t);

  const { urls, collectionId } = (parsedBody.value ?? {}) as {
    urls?: unknown;
    collectionId?: unknown;
  };

  if (!Array.isArray(urls) || urls.length === 0) {
    return NextResponse.json({ error: t('missingUrls') }, { status: 400 });
  }
  if (urls.length > MAX_URLS_PER_REQUEST) {
    return NextResponse.json(
      { error: t('tooManyUrls', { max: MAX_URLS_PER_REQUEST }) },
      { status: 400 },
    );
  }
  if (!urls.every((url): url is string => typeof url === 'string')) {
    return NextResponse.json({ error: t('invalidUrl') }, { status: 400 });
  }

  const resolvedCollectionId =
    typeof collectionId === 'string' && collectionId.trim() !== '' ? collectionId.trim() : null;
  if (resolvedCollectionId !== null && !(await getOwnedCollection(userId, resolvedCollectionId))) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  const pages: Array<{ id: string; filename: string; status: string }> = [];
  const errors: Array<{ url: string; error: string }> = [];

  for (const url of urls) {
    try {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        errors.push({ url, error: t('invalidUrl') });
        continue;
      }

      // Download with SSRF protection and a streamed size cap.
      let res: Response;
      try {
        res = await safeFetch(url, { signal: AbortSignal.timeout(30_000) });
      } catch (err) {
        // Chyba safeFetch nese přeloženou IP nebo síťový detail – klientovi by
        // sloužila jako orákulum interního DNS. Detail jen do logu.
        if (err instanceof UnsafeUrlError) {
          errors.push({ url, error: t('urlNotAllowed') });
        } else {
          console.error('[upload-url] Stahování selhalo:', url, err);
          errors.push({ url, error: t('downloadFailed') });
        }
        continue;
      }
      if (!res.ok) {
        errors.push({ url, error: t('remoteServerStatus', { status: res.status }) });
        continue;
      }

      let buffer: Buffer;
      try {
        buffer = await readBodyWithLimit(res, MAX_SIZE);
      } catch {
        errors.push({ url, error: t('fileTooLarge', { max: MAX_SIZE_MB }) });
        continue;
      }

      // Format is detected from the content, never from Content-Type (SEC-1).
      let image: ValidatedImage;
      try {
        image = await withSharpLimit(() => validateImage(buffer));
      } catch (err) {
        if (!(err instanceof InvalidImageError)) throw err;
        errors.push({ url, error: invalidImageMessage(err, t) });
        continue;
      }

      // Dedup v rámci uživatele; archivované stránky se nepočítají.
      const hash = hashImage(buffer);
      const existing = await findDuplicatePage(userId, hash);
      if (existing) {
        errors.push({ url, error: t('duplicateOfPage', { id: existing.id }) });
        continue;
      }

      // Display filename from URL – the file on disk is `<uuid>.<detected extension>`
      let filename: string;
      const lastSegment = parsed.pathname.split('/').pop() || 'image.jpg';
      try {
        filename = decodeURIComponent(lastSegment);
      } catch {
        filename = lastSegment;
      }

      // Stejně jako upload z UI: detekce prázdné stránky a `order` na konec
      // svazku (URL jdou sekvenčně, takže pořadí odpovídá pořadí v requestu).
      const page = await ingestPage({
        userId,
        collectionId: resolvedCollectionId,
        buffer,
        image,
        hash,
        filename,
      });

      pages.push({ id: page.id, filename: page.filename, status: page.status });
    } catch (err) {
      console.error('[upload-url] Import selhal:', url, err);
      errors.push({ url, error: t('serverError') });
    }
  }

  return NextResponse.json({ pages, errors });
}
