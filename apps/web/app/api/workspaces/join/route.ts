import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { rateLimit } from '@/lib/infrastructure/rate-limit';

// Pozvánkový kód je jediný klíč k členství – bez limitu by šel zkoušet hrubou silou.
const JOIN_LIMIT = 10;
const JOIN_WINDOW_MS = 10 * 60 * 1000;

function isUniqueViolation(e: unknown): boolean {
  return (
    typeof e === 'object' && e !== null && 'code' in e && (e as { code: unknown }).code === 'P2002'
  );
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const t = await getApiTranslations(request, 'api');

  const limit = rateLimit(`workspace-join:${userId}`, JOIN_LIMIT, JOIN_WINDOW_MS);
  if (!limit.ok) {
    return NextResponse.json(
      { error: t('rateLimited') },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    );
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

  const { inviteCode } = body as { inviteCode?: unknown };

  if (typeof inviteCode !== 'string' || inviteCode.trim() === '') {
    return NextResponse.json({ error: t('invalidInviteCode') }, { status: 400 });
  }

  const workspace = await prisma.workspace.findUnique({
    where: { inviteCode: inviteCode.trim() },
    include: { members: { select: { userId: true } } },
  });

  if (!workspace) {
    return NextResponse.json({ error: t('invalidInviteCode') }, { status: 404 });
  }

  if (workspace.type !== 'shared') {
    return NextResponse.json({ error: t('cannotJoinWorkspace') }, { status: 403 });
  }

  // Check if already a member
  const alreadyMember = workspace.members.some((m) => m.userId === userId);
  if (alreadyMember) {
    return NextResponse.json({ error: t('alreadyMember') }, { status: 409 });
  }

  try {
    await prisma.workspaceMember.create({
      data: {
        workspaceId: workspace.id,
        userId,
        role: 'member',
      },
    });
  } catch (e) {
    // Souběžný join téhož uživatele (dvojklik, dvě záložky) – členství už vzniklo
    // v druhém requestu; stejná odpověď jako u kontroly výše, ne 500.
    if (isUniqueViolation(e)) {
      return NextResponse.json({ error: t('alreadyMember') }, { status: 409 });
    }
    throw e;
  }

  const result = await prisma.workspace.findUnique({
    where: { id: workspace.id },
    include: {
      _count: { select: { items: true, members: true } },
      owner: { select: { id: true, name: true, email: true } },
    },
  });

  // Pozvánkový kód vidí jen vlastník workspace (konzistentně s GET /api/workspaces).
  return NextResponse.json(result && { ...result, inviteCode: null });
}
