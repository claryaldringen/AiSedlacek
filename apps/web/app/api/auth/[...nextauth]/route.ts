import { NextRequest, NextResponse } from 'next/server';
import { handlers } from '@/lib/auth';
import { MAX_JSON_BODY_BYTES, readBodyLimited } from '@/lib/infrastructure/read-body';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { isDisabledOAuthPath } from '@/lib/oauth-providers';

/** Vypnutý OAuth poskytovatel neexistuje – 404 bez průchodu Auth.js (a bez chyby v logu). */
function notFoundIfDisabled(request: NextRequest): Response | null {
  return isDisabledOAuthPath(new URL(request.url).pathname)
    ? NextResponse.json({ error: 'Not found' }, { status: 404 })
    : null;
}

export async function GET(request: NextRequest): Promise<Response> {
  return notFoundIfDisabled(request) ?? handlers.GET(request);
}

/**
 * NextAuth čte tělo (přihlášení, odhlášení, CSRF) bez limitu a routa je
 * nepřihlášená – tělo proto načteme se stropem a NextAuthu předáme kopii
 * requestu s už načteným tělem.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const disabled = notFoundIfDisabled(request);
  if (disabled) return disabled;
  let body: Uint8Array | null;
  try {
    body = await readBodyLimited(request, MAX_JSON_BODY_BYTES);
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }
  if (body === null) {
    const t = await getApiTranslations(request, 'api');
    return NextResponse.json({ error: t('requestTooLarge') }, { status: 413 });
  }
  // Nový request skládáme z URL a metadat, ne z `request` samotného: Next 15
  // handleru předává Proxy nad NextRequest a konstruktor Request z Proxy
  // nepřečte interní stav (#state) – `new NextRequest(request, …)` pak padal
  // na 500 u každého přihlášení i odhlášení.
  return handlers.POST(
    new NextRequest(request.url, {
      method: request.method,
      headers: request.headers,
      body: body as BodyInit,
    }),
  );
}
