import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { PUBLIC_WORKSPACE_ID } from '@/lib/infrastructure/workspace';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const t = await getApiTranslations(request, 'api');
  const { id } = await params;

  const workspace = await prisma.workspace.findUnique({
    where: { id },
    include: {
      members: {
        include: { user: { select: { id: true, name: true, email: true } } },
      },
      items: {
        include: {
          collection: {
            include: {
              // Archivované („smazané") stránky se nepočítají.
              _count: { select: { pages: { where: { status: { not: 'archived' } } } } },
            },
          },
          page: {
            include: {
              document: {
                select: {
                  id: true,
                  detectedLanguage: true,
                  translations: { select: { language: true } },
                },
              },
            },
          },
        },
        orderBy: { addedAt: 'desc' },
      },
      owner: { select: { id: true, name: true, email: true } },
    },
  });

  if (!workspace) {
    return NextResponse.json({ error: t('workspaceNotFound') }, { status: 404 });
  }

  // Access check: public workspace is accessible to all authenticated users;
  // otherwise user must be a member
  if (workspace.id !== PUBLIC_WORKSPACE_ID) {
    const isMember = workspace.members.some((m) => m.userId === userId);
    if (!isMember) {
      return NextResponse.json({ error: t('workspaceNotFound') }, { status: 404 });
    }
  }

  // Separate collections and orphan pages for convenience. Archivované stránky
  // nevidí nikdo; ve veřejném workspace jen to, co je (stále) veřejné.
  const isPublicWorkspace = workspace.id === PUBLIC_WORKSPACE_ID;
  const collections = workspace.items
    .map((item) => item.collection)
    .filter((c): c is NonNullable<typeof c> => c !== null && (!isPublicWorkspace || c.isPublic));
  const orphanPages = workspace.items
    .map((item) => item.page)
    .filter(
      (p): p is NonNullable<typeof p> =>
        p !== null && p.status !== 'archived' && (!isPublicWorkspace || p.isPublic),
    );

  // Syrové `items` se nevrací – obsahovaly by i archivované stránky a ve veřejném
  // workspace i položky, které už veřejné nejsou (filtr výše by se obešel).
  // Pozvánkový kód vidí jen vlastník.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { items, inviteCode, ...rest } = workspace;
  return NextResponse.json({
    ...rest,
    inviteCode: workspace.ownerId === userId ? inviteCode : null,
    collections,
    orphanPages,
  });
}

export async function PATCH(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const t = await getApiTranslations(request, 'api');
  const { id } = await params;

  const workspace = await prisma.workspace.findUnique({
    where: { id },
    include: { members: true },
  });

  // Nečlen cizího (domovského i sdíleného) workspace: jako by neexistoval – 403
  // by prozradilo, že ID existuje. Veřejný workspace vidí každý přihlášený.
  if (
    !workspace ||
    (workspace.type !== 'public' && !workspace.members.some((m) => m.userId === userId))
  ) {
    return NextResponse.json({ error: t('workspaceNotFound') }, { status: 404 });
  }

  // Only shared workspaces can be renamed, and only by owner
  if (workspace.type !== 'shared') {
    return NextResponse.json({ error: t('cannotEditWorkspace') }, { status: 403 });
  }

  if (workspace.ownerId !== userId) {
    return NextResponse.json({ error: t('insufficientPermissions') }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: t('invalidJson') }, { status: 400 });
  }

  if (typeof body !== 'object' || body === null) {
    return NextResponse.json({ error: t('invalidBody') }, { status: 400 });
  }

  const { name } = body as { name?: unknown };

  if (typeof name !== 'string' || name.trim() === '') {
    return NextResponse.json({ error: t('workspaceNameRequired') }, { status: 400 });
  }

  const updated = await prisma.workspace.update({
    where: { id },
    data: { name: name.trim() },
    include: {
      _count: { select: { items: true, members: true } },
      owner: { select: { id: true, name: true, email: true } },
    },
  });

  return NextResponse.json(updated);
}

export async function DELETE(
  request: NextRequest,
  { params }: RouteContext,
): Promise<NextResponse> {
  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const t = await getApiTranslations(request, 'api');
  const { id } = await params;

  const workspace = await prisma.workspace.findUnique({
    where: { id },
    include: { members: { where: { userId }, select: { userId: true } } },
  });

  // Nečlen cizího workspace: jako by neexistoval (viz PATCH).
  if (!workspace || (workspace.type !== 'public' && workspace.members.length === 0)) {
    return NextResponse.json({ error: t('workspaceNotFound') }, { status: 404 });
  }

  // Cannot delete home or public workspaces
  if (workspace.type !== 'shared') {
    return NextResponse.json({ error: t('cannotDeleteWorkspace') }, { status: 403 });
  }

  if (workspace.ownerId !== userId) {
    return NextResponse.json({ error: t('insufficientPermissions') }, { status: 403 });
  }

  await prisma.workspace.delete({ where: { id } });

  return NextResponse.json({ ok: true });
}
