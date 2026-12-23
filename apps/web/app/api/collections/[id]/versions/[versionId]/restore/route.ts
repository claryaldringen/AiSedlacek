import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import {
  withCollectionVersionRetry,
  writeCollectionContext,
} from '@/lib/infrastructure/collection-versioning';

type RouteContext = { params: Promise<{ id: string; versionId: string }> };

/**
 * Obnoví kontext svazku ze zvolené verze (text, jazyk i zdrojové URL).
 * Obnovení je taky změna: aktuální stav se ve stejné transakci uloží jako nová
 * verze (`source: restore`), nic se z historie nemaže. Když má svazek už teď
 * stejný text, nezmění se nic (ani jazyk a URL – jejich přepis by nebyl v historii).
 */
export async function POST(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id, versionId } = await params;

  // Obnovit smí jen vlastník – stejně jako ostatní úpravy kontextu.
  const collection = await prisma.collection.findUnique({
    where: { id },
    select: { id: true, userId: true },
  });
  if (!collection || collection.userId !== userId) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  const version = await prisma.collectionVersion.findFirst({
    where: { id: versionId, collectionId: id },
    select: { content: true, contextLanguage: true, contextUrls: true },
  });
  if (!version) {
    return NextResponse.json({ error: t('versionNotFound') }, { status: 404 });
  }

  try {
    const current = await withCollectionVersionRetry(() =>
      prisma.$transaction(async (tx) => {
        const { updated } = await writeCollectionContext(tx, {
          collectionId: id,
          context: version.content,
          source: 'restore',
          data: { contextLanguage: version.contextLanguage, contextUrls: version.contextUrls },
          skipWhenUnchanged: true,
        });
        if (!updated) return null;
        // Skutečný stav po obnovení (při shodném textu zůstal jazyk i URL svazku)
        return tx.collection.findUnique({
          where: { id },
          select: { context: true, contextLanguage: true, contextUrls: true },
        });
      }),
    );
    if (!current) {
      return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
    }
    return NextResponse.json(current);
  } catch (err) {
    // Detail (chyba Prismy) jen do logu, bez obsahu kontextu.
    console.error('[collections/versions/restore] Error:', err);
    return NextResponse.json({ error: t('serverError') }, { status: 500 });
  }
}
