import { NextRequest, NextResponse } from 'next/server';
import { isUnauthorizedError, withFreshUser } from '@/lib/auth';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';

/**
 * DELETE /api/auth/cli/tokens – „Odhlásit všechna CLI“: zruší všechny API
 * tokeny přihlášeného uživatele i nevyměněné kódy `ais login`. Jen ze session
 * v prohlížeči (ne Bearer) – je to cesta, jak zneplatnit token ze ztraceného
 * zařízení i pro účty bez hesla (Google, GitHub), které nemají reset hesla.
 */
export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  try {
    const revoked = await withFreshUser(async (tx, userId) => {
      await tx.cliAuthCode.deleteMany({ where: { userId } });
      const { count } = await tx.apiToken.deleteMany({ where: { userId } });
      return count;
    });
    console.log(`[cli/tokens] Zrušeno API tokenů: ${revoked}`);
    return NextResponse.json({ revoked });
  } catch (err) {
    if (isUnauthorizedError(err)) {
      return NextResponse.json({ error: t('notLoggedIn') }, { status: 401 });
    }
    console.error('[cli/tokens] Zrušení tokenů selhalo:', err);
    return NextResponse.json({ error: t('serverError') }, { status: 500 });
  }
}
