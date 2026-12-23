import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';

type RouteContext = { params: Promise<{ id: string }> };

/** Strop seznamu – nejnovější verze; text se načítá až po rozbalení jedné verze. */
const MAX_VERSIONS = 100;

/**
 * Historie verzí kontextu svazku – jen přehled (bez textu, ten vrací
 * `versions/[versionId]`). Kontexty mají desítky kB a verzí přibývá s každou
 * změnou; seznam s texty by rostl bez omezení.
 */
export async function GET(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  // Historii čte jen vlastník svazku: může obsahovat text, který před sdílením
  // nebo zveřejněním smazal. Člen sdíleného workspace ani veřejnost ji nevidí
  // (UI ji nabízí jen v dialogu kontextu, který se otevírá vlastníkovi).
  const collection = await prisma.collection.findUnique({
    where: { id },
    select: { id: true, userId: true },
  });
  if (!collection || collection.userId !== userId) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  const versions = await prisma.collectionVersion.findMany({
    where: { collectionId: id },
    orderBy: { version: 'desc' },
    take: MAX_VERSIONS,
    select: {
      id: true,
      version: true,
      source: true,
      model: true,
      contextLanguage: true,
      createdAt: true,
    },
  });

  return NextResponse.json(versions);
}
