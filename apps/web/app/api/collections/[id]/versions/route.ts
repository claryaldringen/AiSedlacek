import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { canReadCollection } from '@/lib/infrastructure/authz';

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

  // Historii smí číst vlastník a členové sdíleného workspace (obnovit jen vlastník).
  // Veřejnost svazku nestačí: historie může obsahovat text, který vlastník před
  // zveřejněním smazal – stejně jako u verzí dokumentů.
  const collection = await prisma.collection.findUnique({
    where: { id },
    select: { id: true, userId: true, isPublic: true },
  });
  if (!collection || !(await canReadCollection(userId, collection, { allowPublic: false }))) {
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

  // Model AI změn je údaj o útratě vlastníka – členům workspace se nevrací
  // (stejně jako u verzí dokumentů).
  const isOwner = collection.userId === userId;
  return NextResponse.json(isOwner ? versions : versions.map((v) => ({ ...v, model: null })));
}
