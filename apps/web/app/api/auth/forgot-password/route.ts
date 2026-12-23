import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/infrastructure/db';
import { getEmailProvider } from '@/lib/adapters/email';
import { rateLimit, clientIp } from '@/lib/infrastructure/rate-limit';
import { getApiTranslations, getLocaleFromRequest } from '@/lib/infrastructure/api-locale';
import { bodyErrorResponse, readJsonBody } from '@/lib/infrastructure/read-body';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');
  const locale = getLocaleFromRequest(request);

  // Per-IP throttle (independent of whether the email exists → no enumeration).
  const rl = rateLimit(`forgot:${clientIp(request)}`, 10, 60 * 60 * 1000);
  if (!rl.ok) {
    return NextResponse.json(
      { error: t('rateLimited'), retryAfterSeconds: rl.retryAfterSeconds },
      { status: 429 },
    );
  }

  // Nepřihlášená routa – tělo jen se stropem velikosti (viz read-body.ts).
  const parsed = await readJsonBody(request);
  if (!parsed.ok) return bodyErrorResponse(parsed.error, t);
  const body = parsed.value;

  const { email: rawEmail } = (body as { email?: string }) ?? {};

  if (!rawEmail || typeof rawEmail !== 'string') {
    return NextResponse.json({ error: t('emailRequired') }, { status: 400 });
  }

  const email = rawEmail.toLowerCase().trim();

  // Always return success to prevent email enumeration
  const successMessage = t('forgotPasswordSuccess');

  // Limit na adresáta (klíč je hash – e-mail volí klient): bez něj šlo cizí
  // schránku zahltit a opakovaným voláním zneplatnit právě doručený odkaz.
  // Odpověď je stejná jako úspěch, aby limit neprozrazoval existenci účtu.
  const emailKey = crypto.createHash('sha256').update(email).digest('base64url');
  if (!rateLimit(`forgot:email:${emailKey}`, 3, 60 * 60 * 1000).ok) {
    return NextResponse.json({ message: successMessage });
  }

  // Check if user exists and has a password (not OAuth-only)
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, password: true },
  });

  if (!user || !user.password) {
    return NextResponse.json({ message: successMessage });
  }

  // Generate token and store hash
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

  // Starší odkazy přestávají platit až s vydáním nového.
  await prisma.passwordResetToken.deleteMany({ where: { email } });
  await prisma.passwordResetToken.create({
    data: {
      email,
      tokenHash,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour
    },
  });

  const baseUrl = process.env.NEXTAUTH_URL ?? 'http://localhost:3003';
  const resetUrl = `${baseUrl}/reset-password?token=${token}`;

  // Bez čekání na poskytovatele e-mailu: doba odpovědi ani jeho výpadek
  // nesmí prozradit, že účet existuje.
  void getEmailProvider()
    .then((provider) => provider.sendPasswordReset(email, resetUrl, locale))
    .catch((err: unknown) => console.error('[forgot-password] Failed to send email:', err));

  return NextResponse.json({ message: successMessage });
}
