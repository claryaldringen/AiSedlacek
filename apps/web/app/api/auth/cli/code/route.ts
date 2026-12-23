import { NextRequest, NextResponse } from 'next/server';
import { isUnauthorizedError, withFreshUser } from '@/lib/auth';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { isValidCodeChallenge, issueCliAuthCode } from '@/lib/infrastructure/cli-auth-code';

/**
 * POST /api/auth/cli/code – autorizační stránka `ais login` (CLI ≥ 0.3.0) vydá
 * pro přihlášeného uživatele jednorázový kód svázaný s PKCE výzvou z CLI.
 * Body: { codeChallenge } (base64url SHA-256 ověřovače, metoda S256).
 * Token se vydá až výměnou kódu v POST /api/auth/cli/exchange.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: t('invalidJson') }, { status: 400 });
  }
  const { codeChallenge } = (body as { codeChallenge?: unknown }) ?? {};
  if (!isValidCodeChallenge(codeChallenge)) {
    return NextResponse.json({ error: t('invalidBody') }, { status: 400 });
  }

  try {
    // Kontrola session a zápis kódu v jedné transakci – viz withFreshUser
    const code = await withFreshUser((tx, userId) => issueCliAuthCode(userId, codeChallenge, tx));
    return NextResponse.json({ code });
  } catch (err) {
    if (isUnauthorizedError(err)) {
      return NextResponse.json({ error: t('notLoggedIn') }, { status: 401 });
    }
    console.error('[cli/code] Vydání kódu selhalo:', err);
    return NextResponse.json({ error: t('serverError') }, { status: 500 });
  }
}
