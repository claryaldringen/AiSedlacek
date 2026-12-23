import * as crypto from 'node:crypto';
import { prisma } from '@/lib/infrastructure/db';

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Po kolika dnech bez použití API token CLI přestává platit. */
export const API_TOKEN_IDLE_DAYS = 180;

export async function resolveUserFromToken(authHeader: string | null): Promise<string | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;

  const token = authHeader.slice(7);
  if (!token) return null;

  const tokenHash = hashToken(token);
  const apiToken = await prisma.apiToken.findUnique({
    where: { tokenHash },
  });

  if (!apiToken) return null;

  // Klouzavá platnost: token nepoužitý déle než API_TOKEN_IDLE_DAYS přestává
  // platit (ztracený notebook, zapomenutý token). Stačí nové `ais login`.
  const lastActivity = apiToken.lastUsedAt ?? apiToken.createdAt;
  if (Date.now() - lastActivity.getTime() > API_TOKEN_IDLE_DAYS * 24 * 60 * 60 * 1000) {
    prisma.apiToken.delete({ where: { id: apiToken.id } }).catch(() => {});
    return null;
  }

  // Update lastUsedAt (fire and forget)
  prisma.apiToken
    .update({
      where: { id: apiToken.id },
      data: { lastUsedAt: new Date() },
    })
    .catch(() => {});

  return apiToken.userId;
}

/** Kolik API tokenů smí mít jeden uživatel – starší se při vydání nového ruší. */
export const MAX_API_TOKENS_PER_USER = 20;

/**
 * Po vydání nového tokenu zruší nejstarší nad limit. Tokeny nemají správu
 * v UI a každé `ais login` vydá nový – bez stropu by jich přibývalo bez omezení.
 */
export async function pruneApiTokens(userId: string): Promise<void> {
  const surplus = await prisma.apiToken.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    skip: MAX_API_TOKENS_PER_USER,
    select: { id: true },
  });
  if (surplus.length === 0) return;
  await prisma.apiToken.deleteMany({ where: { id: { in: surplus.map((t) => t.id) } } });
}

export { hashToken };
