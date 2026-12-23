import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { hashToken, resolveUserFromToken } from '@/lib/infrastructure/api-auth';

// Token se vydává jen výměnou jednorázového kódu (POST /api/auth/cli/exchange).
// Vydání přímo ze session pro CLI ≤ 0.2.0 (token v URL callbacku) je zrušené.

// DELETE: zneplatnění tokenu (`ais logout`)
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
