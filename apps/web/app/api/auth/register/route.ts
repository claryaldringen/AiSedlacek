import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/infrastructure/db';
import { sendVerificationEmail } from '@/lib/infrastructure/verification';
import { rateLimit, clientIp } from '@/lib/infrastructure/rate-limit';
import { getApiTranslations, getLocaleFromRequest } from '@/lib/infrastructure/api-locale';
import { bodyErrorResponse, readJsonBody } from '@/lib/infrastructure/read-body';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@/lib/infrastructure/password-policy';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');
  const locale = getLocaleFromRequest(request);

  // Throttle per IP — limits mail-bombing and bcrypt CPU abuse.
  const rl = rateLimit(`register:${clientIp(request)}`, 10, 60 * 60 * 1000);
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

  const {
    name,
    email: rawEmail,
    password,
  } = (body as { name?: unknown; email?: unknown; password?: unknown }) ?? {};

  if (typeof rawEmail !== 'string' || typeof password !== 'string' || !rawEmail || !password) {
    return NextResponse.json({ error: t('emailPasswordRequired') }, { status: 400 });
  }
  const trimmedName = typeof name === 'string' ? name.trim().slice(0, 200) : '';

  const email = rawEmail.toLowerCase().trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: t('emailPasswordRequired') }, { status: 400 });
  }

  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    return NextResponse.json({ error: t('passwordTooShort') }, { status: 400 });
  }

  const hashedPassword = await bcrypt.hash(password, 12);

  // Check existing user. NEVER delete an existing account here — this endpoint is
  // unauthenticated, and prisma.user.delete cascades to Account/Session/Collection/
  // Page/Workspace/ApiToken. A verified user, or any user with linked OAuth accounts
  // (whose emailVerified may be null but must not be destroyed), is treated as a
  // conflict. An unverified credentials-only account is re-registered in place via
  // UPDATE so a pending sign-up can be retried without data loss. Přepsání hesla
  // cizí rozpracované registrace účet nezpřístupní: ověření e-mailu se dokončuje
  // až přihlášením heslem (lib/auth.ts), takže odkaz z e-mailu sám nestačí.
  const existing = await prisma.user.findUnique({
    where: { email },
    include: { accounts: { select: { id: true } } },
  });
  if (existing) {
    if (existing.emailVerified || existing.accounts.length > 0) {
      return NextResponse.json({ error: t('userAlreadyExists') }, { status: 409 });
    }
    await prisma.user.update({
      where: { id: existing.id },
      data: { name: trimmedName || existing.name, password: hashedPassword },
    });
  } else {
    await prisma.user.create({
      data: {
        name: trimmedName || null,
        email,
        password: hashedPassword,
      },
    });
  }

  try {
    await sendVerificationEmail(email, locale);
  } catch (err) {
    console.error('[register] Failed to send verification email:', err);
    // User is created but email failed — they can use "resend" later
  }

  return NextResponse.json({ message: t('verificationEmailSent'), email }, { status: 201 });
}
