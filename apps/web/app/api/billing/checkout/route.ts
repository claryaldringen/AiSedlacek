import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { prisma } from '@/lib/infrastructure/db';
import { bodyErrorResponse, readJsonBody } from '@/lib/infrastructure/read-body';

const MIN_AMOUNT_CZK = 100;
const MAX_AMOUNT_CZK = 10_000;

export async function POST(request: Request): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  const body = await readJsonBody(request);
  if (!body.ok) return bodyErrorResponse(body.error, t);

  // Celé koruny – desetinná částka by dala neceločíselné `unit_amount` (chyba
  // Stripe) a řetězec „500“ by prošel porovnáním, ale do názvu položky šel jako text.
  const amountCzk =
    typeof body.value === 'object' && body.value !== null
      ? (body.value as { amountCzk?: unknown }).amountCzk
      : undefined;
  if (
    typeof amountCzk !== 'number' ||
    !Number.isInteger(amountCzk) ||
    amountCzk < MIN_AMOUNT_CZK ||
    amountCzk > MAX_AMOUNT_CZK
  ) {
    return NextResponse.json({ error: t('invalidPaymentAmount') }, { status: 400 });
  }

  if (!process.env.STRIPE_SECRET_KEY) {
    return NextResponse.json({ error: t('paymentNotConfigured') }, { status: 503 });
  }

  const baseUrl = (process.env.NEXTAUTH_URL ?? 'http://localhost:3003').trim();

  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

    const checkoutSession = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [
        {
          price_data: {
            currency: 'czk',
            product_data: { name: `Dobití ${amountCzk} Kč tokenů` },
            unit_amount: amountCzk * 100,
          },
          quantity: 1,
        },
      ],
      mode: 'payment',
      customer_email:
        (await prisma.user.findUnique({ where: { id: userId }, select: { email: true } }))?.email ??
        undefined,
      locale: 'cs',
      metadata: { userId },
      success_url: `${baseUrl}/workspace/billing?success=true`,
      cancel_url: `${baseUrl}/workspace/billing?cancelled=true`,
    });

    return NextResponse.json({ url: checkoutSession.url });
  } catch (e) {
    console.error('Stripe checkout error:', e);
    // Chyba Stripe (ID požadavku, detail klíče) jen do logu.
    return NextResponse.json({ error: t('serverError') }, { status: 500 });
  }
}
