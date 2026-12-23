import { NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { readTextBody } from '@/lib/infrastructure/read-body';
import { logSyncError, syncPaymentRequest } from '@/lib/infrastructure/uctarna-payments';
import {
  getUctarnaConfig,
  isUctarnaId,
  verifyWebhookSignature,
} from '@/lib/infrastructure/uctarna';

/** Tělo webhooku má stovky bajtů; strop chrání nepřihlášenou routu (viz read-body.ts). */
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

/**
 * Webhook Účtárny (`payment_request.paid`, `payment_request.expired`).
 *
 * Podepsané tělo slouží jen jako podnět: z něj se bere pouze id požadavku,
 * stav a částka se před připsáním přečtou dotazem do Účtárny. 2xx odchází až
 * po zpracování – při chybě Účtárna doručení zopakuje a opakované doručení
 * nic nepřipíše dvakrát (idempotence ledgeru).
 */
export async function POST(request: Request): Promise<NextResponse> {
  const config = getUctarnaConfig();
  const secret = process.env.UCTARNA_WEBHOOK_SECRET?.trim();
  if (!config || !secret) {
    console.error(
      '[uctarna-webhook] UCTARNA_URL, UCTARNA_API_KEY nebo UCTARNA_WEBHOOK_SECRET není nastaven',
    );
    return NextResponse.json({ error: 'Uctarna is not configured' }, { status: 503 });
  }

  const signature = request.headers.get('x-uctarna-signature');
  if (!signature) {
    return NextResponse.json({ error: 'Missing signature' }, { status: 400 });
  }

  const raw = await readTextBody(request, MAX_WEBHOOK_BODY_BYTES);
  if (!raw.ok) {
    return raw.error === 'too_large'
      ? NextResponse.json({ error: 'Payload too large' }, { status: 413 })
      : NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  if (!verifyWebhookSignature(raw.value, signature, secret)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.value) as unknown;
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  const event =
    typeof payload === 'object' && payload !== null
      ? (payload as { event?: unknown }).event
      : undefined;
  const paymentRequest =
    typeof payload === 'object' && payload !== null
      ? (payload as { paymentRequest?: unknown }).paymentRequest
      : undefined;
  const uctarnaId =
    typeof paymentRequest === 'object' && paymentRequest !== null
      ? (paymentRequest as { id?: unknown }).id
      : undefined;

  if (
    typeof event !== 'string' ||
    !event.startsWith('payment_request.') ||
    !isUctarnaId(uctarnaId)
  ) {
    // Neznámá událost – potvrdit, ať ji Účtárna neposílá znovu.
    return NextResponse.json({ received: true });
  }

  const local = await prisma.paymentRequest.findUnique({ where: { uctarnaId } });
  if (!local) {
    // Opakování nepomůže (záznam se sám neobjeví) – potvrdit a nechat stopu v logu.
    console.error(
      `[uctarna-webhook] Událost ${event} pro neznámý požadavek ${uctarnaId} – ` +
        'pokud jde o zaplacenou platbu, dohledat v Účtárně a připsat ručně',
    );
    return NextResponse.json({ received: true });
  }

  try {
    await syncPaymentRequest(config, local);
  } catch (err) {
    // Účtárna neodpověděla nebo selhal zápis – ne-2xx, doručení se zopakuje.
    logSyncError(uctarnaId, err);
    return NextResponse.json({ error: 'Processing failed' }, { status: 503 });
  }

  return NextResponse.json({ received: true });
}
