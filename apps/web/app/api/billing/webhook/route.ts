import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { createTransaction, czkToTokens } from '@/lib/infrastructure/billing';
import { readTextBody } from '@/lib/infrastructure/read-body';

// Události Stripe mají jednotky až desítky kB; strop chrání nepřihlášenou routu
// před obřím tělem (viz read-body.ts).
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/**
 * DOČASNÉ – webhook přímého napojení na Stripe. Od 2026-12 jde platba kartou
 * přes Účtárnu a AiSedlacek vlastní Checkout nezakládá; routa zůstává jednu
 * verzi jen kvůli platbám rozpracovaným v okamžiku nasazení (Checkout session
 * platí 24 h). V následující verzi odstranit i s balíčkem `stripe`
 * a proměnnými `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET`.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  // Bez konfigurace by `new Stripe(undefined)` vyhodilo neošetřenou výjimku (500
  // se stack trace v logu při každém pokusu). 503 = Stripe doručení zopakuje.
  if (!secretKey || !webhookSecret) {
    console.error('[stripe-webhook] STRIPE_SECRET_KEY nebo STRIPE_WEBHOOK_SECRET není nastaven');
    return NextResponse.json({ error: 'Stripe is not configured' }, { status: 503 });
  }
  const stripe = new Stripe(secretKey);
  const sig = request.headers.get('stripe-signature');

  if (!sig) {
    return NextResponse.json({ error: 'Missing signature' }, { status: 400 });
  }

  const raw = await readTextBody(request, MAX_WEBHOOK_BODY_BYTES);
  if (!raw.ok) {
    return raw.error === 'too_large'
      ? NextResponse.json({ error: 'Payload too large' }, { status: 413 })
      : NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }
  const body = raw.value;

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, sig, webhookSecret);
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as Stripe.Checkout.Session;
    // Účet Stripe může sdílet Účtárna: její platební stránky nesou
    // `client_reference_id` a `metadata.payment_request` (AiSedlacek je nikdy
    // nenastavoval). Takovou platbu připisuje Účtárna přes svůj webhook –
    // tady by se připsala podruhé.
    if (session.client_reference_id || session.metadata?.payment_request) {
      return NextResponse.json({ received: true });
    }

    const userId = session.metadata?.userId;
    const amountTotal = session.amount_total; // in halire

    if (typeof userId !== 'string' || userId.length === 0) {
      console.error('[stripe-webhook] Invalid or missing userId in session metadata', {
        sessionId: session.id,
        userId,
      });
      return NextResponse.json({ received: true });
    }

    if (typeof amountTotal !== 'number' || amountTotal <= 0) {
      console.error('[stripe-webhook] Invalid or missing amountTotal in session', {
        sessionId: session.id,
        amountTotal,
      });
      return NextResponse.json({ received: true });
    }

    // czkToTokens assumes CZK halíře — refuse to credit other currencies.
    if (session.currency && session.currency.toLowerCase() !== 'czk') {
      console.error('[stripe-webhook] Unexpected currency', {
        sessionId: session.id,
        currency: session.currency,
      });
      return NextResponse.json({ received: true });
    }

    // Only credit fully-paid sessions.
    if (session.payment_status && session.payment_status !== 'paid') {
      return NextResponse.json({ received: true });
    }

    const tokens = czkToTokens(amountTotal);

    await createTransaction({
      userId,
      type: 'topup_stripe',
      amount: tokens,
      amountCzk: amountTotal,
      description: `Dobití kartou: ${(amountTotal / 100).toFixed(0)} Kč`,
      // Use the checkout session id as the idempotency key — it is always present
      // and stable across webhook retries (payment_intent can be null), so a
      // redelivered event won't double-credit.
      referenceId: session.id,
    });
  }

  // Vratka a spor: kredit se automaticky neodebírá (mohl být už utracen a zůstatek
  // nesmí do minusu) – jen stopa v logu pro ruční dořešení.
  if (event.type === 'charge.refunded') {
    const charge = event.data.object as Stripe.Charge;
    console.warn('[stripe-webhook] Platba byla vrácena – kredit zkontrolovat ručně', {
      chargeId: charge.id,
      paymentIntent: charge.payment_intent,
      amountRefunded: charge.amount_refunded,
    });
  } else if (event.type === 'charge.dispute.created') {
    const dispute = event.data.object as Stripe.Dispute;
    console.warn('[stripe-webhook] Spor o platbu (chargeback) – kredit zkontrolovat ručně', {
      disputeId: dispute.id,
      chargeId: dispute.charge,
      paymentIntent: dispute.payment_intent,
      amount: dispute.amount,
    });
  }

  return NextResponse.json({ received: true });
}
