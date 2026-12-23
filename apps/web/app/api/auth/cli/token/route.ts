import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'node:crypto';
import { prisma } from '@/lib/infrastructure/db';
import { hashToken, pruneApiTokens, resolveUserFromToken } from '@/lib/infrastructure/api-auth';
import { isUnauthorizedError, withFreshUser } from '@/lib/auth';

// POST: Exchange session auth for API token (called after OAuth consent)
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export async function POST(_request: NextRequest): Promise<NextResponse> {
  try {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);

    // Kontrola session a zápis tokenu v jedné transakci – viz withFreshUser
    const userId = await withFreshUser(async (tx, uid) => {
      await tx.apiToken.create({ data: { userId: uid, tokenHash, name: 'CLI' } });
      return uid;
    });
    await pruneApiTokens(userId).catch(() => undefined);

    return NextResponse.json({ token });
  } catch (err) {
    if (isUnauthorizedError(err)) {
      return NextResponse.json({ error: 'Nepřihlášen' }, { status: 401 });
    }
    console.error('[cli/token] Vydání tokenu selhalo:', err);
    return NextResponse.json({ error: 'Chyba serveru' }, { status: 500 });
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
