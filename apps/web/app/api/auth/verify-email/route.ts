import { NextRequest, NextResponse } from 'next/server';

/**
 * Starší ověřovací odkazy z e-mailů (`/api/auth/verify-email?token=…`).
 * Routa sama nic neověřuje – GET nesmí měnit stav (poštovní brány odkazy
 * předem otevírají). Jen přesměruje na přihlášení, kde se ověření dokončí
 * zadáním hesla (lib/auth.ts → verifyEmailWithToken).
 */
export function GET(request: NextRequest): NextResponse {
  const rawToken = request.nextUrl.searchParams.get('token');
  const baseUrl = process.env.NEXTAUTH_URL ?? 'http://localhost:3003';

  if (!rawToken || !/^[a-f0-9]{16,128}$/i.test(rawToken)) {
    return NextResponse.redirect(
      `${baseUrl}/login?error=${rawToken ? 'invalid' : 'missing'}-token`,
    );
  }
  return NextResponse.redirect(`${baseUrl}/login?verifyToken=${rawToken}`);
}
