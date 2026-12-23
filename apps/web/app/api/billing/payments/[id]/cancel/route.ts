import { NextResponse } from 'next/server';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { prisma } from '@/lib/infrastructure/db';
import { rateLimit } from '@/lib/infrastructure/rate-limit';
import { logSyncError, syncPaymentRequest, toView } from '@/lib/infrastructure/uctarna-payments';
import { cancelPaymentRequest, getUctarnaConfig, UctarnaError } from '@/lib/infrastructure/uctarna';

/** Nejvýš tolik zrušení na uživatele za okno (víc než kolik jde požadavků založit). */
const CANCEL_LIMIT = 10;
const CANCEL_WINDOW_MS = 10 * 60 * 1000;

/**
 * Zruší nezaplacený požadavek (v Účtárně i lokálně). Když Účtárna zrušení
 * odmítne, protože platba mezitím dorazila, požadavek se místo toho připíše.
 * Vrací aktuální stav požadavku – UI podle něj pozná, co se stalo.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  const { id } = await params;
  // Cizí požadavek se tváří jako neexistující.
  const local = await prisma.paymentRequest.findFirst({ where: { id, userId } });
  if (!local) {
    return NextResponse.json({ error: t('notFound') }, { status: 404 });
  }
  if (local.status === 'paid' || local.status === 'cancelled') {
    return NextResponse.json({ request: toView(local) });
  }

  const config = getUctarnaConfig();
  if (!config) {
    return NextResponse.json({ error: t('bankTransferNotConfigured') }, { status: 503 });
  }

  // Každé zrušení je volání Účtárny – stejně jako u ověření ho držet na uzdě.
  const limit = rateLimit(`bank-payment-cancel:${userId}`, CANCEL_LIMIT, CANCEL_WINDOW_MS);
  if (!limit.ok) {
    return NextResponse.json(
      { error: t('rateLimited'), retryAfterSeconds: limit.retryAfterSeconds },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    );
  }

  try {
    await cancelPaymentRequest(config, local.uctarnaId);
  } catch (err) {
    if (err instanceof UctarnaError && err.kind === 'rejected') {
      // Uhrazený požadavek zrušit nejde – platba dorazila dřív než zrušení.
      try {
        const synced = await syncPaymentRequest(config, local);
        return NextResponse.json({ request: toView(synced.request) });
      } catch (syncErr) {
        logSyncError(local.uctarnaId, syncErr);
        return NextResponse.json({ error: t('bankTransferUnavailable') }, { status: 502 });
      }
    }
    logSyncError(local.uctarnaId, err);
    return NextResponse.json({ error: t('bankTransferUnavailable') }, { status: 502 });
  }

  // Jen nezaplacený: souběžně připsanou platbu (webhook) zrušení nepřepíše.
  await prisma.paymentRequest.updateMany({
    where: { id: local.id, status: { not: 'paid' } },
    data: { status: 'cancelled', lastCheckedAt: new Date() },
  });
  const updated = await prisma.paymentRequest.findUnique({ where: { id: local.id } });
  return NextResponse.json({ request: toView(updated ?? local) });
}
