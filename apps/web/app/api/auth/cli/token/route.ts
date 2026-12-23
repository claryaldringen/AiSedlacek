import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'node:crypto';
import { prisma } from '@/lib/infrastructure/db';
import { hashToken, pruneApiTokens, resolveUserFromToken } from '@/lib/infrastructure/api-auth';
import { requireFreshUserId } from '@/lib/auth';

// POST: Exchange session auth for API token (called after OAuth consent)
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export async function POST(_request: NextRequest): Promise<NextResponse> {
  try {
    const userId = await requireFreshUserId();

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);

    await prisma.apiToken.create({
      data: {
        userId,
        tokenHash,
        name: 'CLI',
      },
    });
    await pruneApiTokens(userId).catch(() => undefined);

    return NextResponse.json({ token });
  } catch {
    return NextResponse.json({ error: 'Nepřihlášen' }, { status: 401 });
  }
}

// DELETE: Revoke API token
export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const authHeader = request.headers.get('authorization');
  const userId = await resolveUserFromToken(authHeader);
  if (!userId) {
    return NextResponse.json({ error: 'Neplatný token' }, { status: 401 });
  }

  const token = authHeader!.slice(7);
  const tokenHash = hashToken(token);

  await prisma.apiToken.delete({
    where: { tokenHash },
  });

  return NextResponse.json({ ok: true });
}
