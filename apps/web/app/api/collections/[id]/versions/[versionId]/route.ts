import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { canReadCollection } from '@/lib/infrastructure/authz';

type RouteContext = { params: Promise<{ id: string; versionId: string }> };

/** Jedna verze kontextu svazku včetně textu (náhled v historii). */
export async function GET(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id, versionId } = await params;

  // Stejná práva jako seznam verzí: vlastník a členové sdíleného workspace,
  // veřejnost svazku nestačí.
  const collection = await prisma.collection.findUnique({
    where: { id },
    select: { id: true, userId: true, isPublic: true },
  });
  if (!collection || !(await canReadCollection(userId, collection, { allowPublic: false }))) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  // Verze se hledá jen v rámci svazku z URL – ID verze cizího svazku nic nevrátí.
  const version = await prisma.collectionVersion.findFirst({
    where: { id: versionId, collectionId: id },
    select: {
      id: true,
      version: true,
      source: true,
      model: true,
      contextLanguage: true,
      contextUrls: true,
      createdAt: true,
      content: true,
    },
  });
  if (!version) {
    return NextResponse.json({ error: t('versionNotFound') }, { status: 404 });
  }

  const isOwner = collection.userId === userId;
  return NextResponse.json(isOwner ? version : { ...version, model: null });
}
