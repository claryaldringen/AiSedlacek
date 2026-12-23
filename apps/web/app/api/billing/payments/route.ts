import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations, getLocaleFromRequest } from '@/lib/infrastructure/api-locale';
import { prisma } from '@/lib/infrastructure/db';
import { rateLimit } from '@/lib/infrastructure/rate-limit';
import { bodyErrorResponse, readJsonBody } from '@/lib/infrastructure/read-body';
import {
  BANK_TOPUP_MAX_CZK,
  BANK_TOPUP_MIN_CZK,
  MAX_OPEN_REQUESTS,
  PAYMENT_VALIDITY_MS,
  REFERENCE_PREFIX,
  buildReturnUrl,
  listPaymentRequests,
  toView,
} from '@/lib/infrastructure/uctarna-payments';
import {
  cancelPaymentRequest,
  createPaymentRequest,
  getUctarnaConfig,
  trustedCardUrl,
  UctarnaError,
  type CreatePaymentRequestInput,
  type UctarnaConfig,
  type UctarnaPaymentRequest,
} from '@/lib/infrastructure/uctarna';

/** Nejvýš tolik založených požadavků na uživatele za okno (každý spotřebuje jeden VS). */
const CREATE_LIMIT = 5;
const CREATE_WINDOW_MS = 10 * 60 * 1000;

/** Třída advisory zámku pro zakládání plateb (billing v packages/db má 727_001). */
const PAYMENT_CREATE_LOCK_CLASS = 727_002;

/** Uživatel už má plný počet nezaplacených požadavků. */
class TooManyOpenRequestsError extends Error {}

/** Přehled platebních požadavků uživatele (bez dotazu do Účtárny). */
export async function GET(): Promise<NextResponse> {
  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  return NextResponse.json({ requests: await listPaymentRequests(userId) });
}

/**
 * Založení zopakuje jednou při výpadku spojení: `reference` je pro požadavek
 * stálá a Účtárna podle ní vrátí tentýž požadavek, takže druhý pokus nezaloží
 * duplicitu, ani když první ve skutečnosti prošel a ztratila se jen odpověď.
 */
async function createWithRetry(
  config: UctarnaConfig,
  input: CreatePaymentRequestInput,
): Promise<UctarnaPaymentRequest> {
  try {
    return await createPaymentRequest(config, input);
  } catch (err) {
    if (err instanceof UctarnaError && err.kind === 'unavailable') {
      return createPaymentRequest(config, input);
    }
    throw err;
  }
}

/**
 * Založí dobití: požadavek v Účtárně (ta přidělí variabilní symbol, složí QR
 * Platbu a dá odkaz na platbu kartou) a lokální záznam, podle kterého se
 * platba později připíše. Uživatel pak zaplatí převodem, nebo kartou.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  const body = await readJsonBody(request);
  if (!body.ok) return bodyErrorResponse(body.error, t);

  // Celé koruny ve stejných mezích jako platba kartou.
  const amountCzk =
    typeof body.value === 'object' && body.value !== null
      ? (body.value as { amountCzk?: unknown }).amountCzk
      : undefined;
  if (
    typeof amountCzk !== 'number' ||
    !Number.isInteger(amountCzk) ||
    amountCzk < BANK_TOPUP_MIN_CZK ||
    amountCzk > BANK_TOPUP_MAX_CZK
  ) {
    return NextResponse.json({ error: t('invalidPaymentAmount') }, { status: 400 });
  }

  const config = getUctarnaConfig();
  if (!config) {
    return NextResponse.json({ error: t('bankTransferNotConfigured') }, { status: 503 });
  }

  const now = new Date();
  const open = await prisma.paymentRequest.count({
    where: { userId, status: 'pending', expiresAt: { gt: now } },
  });
  if (open >= MAX_OPEN_REQUESTS) {
    return NextResponse.json(
      { error: t('tooManyPendingPayments', { max: MAX_OPEN_REQUESTS }) },
      { status: 409 },
    );
  }

  const limit = rateLimit(`bank-payment-create:${userId}`, CREATE_LIMIT, CREATE_WINDOW_MS);
  if (!limit.ok) {
    return NextResponse.json(
      { error: t('rateLimited'), retryAfterSeconds: limit.retryAfterSeconds },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    );
  }

  const amountHalere = amountCzk * 100;
  // Id lokálního záznamu je známé předem: nese ho `reference` i adresa návratu.
  const paymentId = randomUUID();
  const reference = `${REFERENCE_PREFIX}${paymentId}`;
  const expiresAt = new Date(now.getTime() + PAYMENT_VALIDITY_MS);

  let remote: UctarnaPaymentRequest;
  try {
    remote = await createWithRetry(config, {
      reference,
      amountHalere,
      description: 'Dobití kreditu AI Sedláček',
      expiresAt,
      returnUrl: buildReturnUrl(getLocaleFromRequest(request), paymentId),
      metadata: { userId },
    });
  } catch (err) {
    console.error(
      `[uctarna] Založení platby selhalo (uživatel ${userId}, ${amountCzk} Kč):`,
      err instanceof UctarnaError ? err.message : err,
    );
    return NextResponse.json({ error: t('bankTransferUnavailable') }, { status: 502 });
  }

  if (
    remote.reference !== reference ||
    remote.amountHalere !== amountHalere ||
    remote.currency !== 'CZK' ||
    remote.status !== 'pending'
  ) {
    // Účtárna vrátila něco jiného, než o co šlo – takovou platbu uživateli neukazovat.
    console.error(`[uctarna] Založený požadavek ${remote.id} neodpovídá zadání (${reference})`);
    return NextResponse.json({ error: t('bankTransferUnavailable') }, { status: 502 });
  }

  try {
    // Strop se závazně počítá až tady, pod zámkem uživatele: předběžná kontrola
    // výše by dvěma souběžným požadavkům (dvě záložky) dovolila strop překročit.
    const created = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYMENT_CREATE_LOCK_CLASS}::int, hashtext(${userId}))`;
      const stillOpen = await tx.paymentRequest.count({
        where: { userId, status: 'pending', expiresAt: { gt: new Date() } },
      });
      if (stillOpen >= MAX_OPEN_REQUESTS) throw new TooManyOpenRequestsError();
      return tx.paymentRequest.create({
        data: {
          id: paymentId,
          userId,
          uctarnaId: remote.id,
          reference,
          amountCzk: amountHalere,
          variableSymbol: remote.variableSymbol,
          account: remote.payment.account,
          iban: remote.payment.iban,
          spayd: remote.payment.spayd,
          // Jen odkaz ověřený proti veřejné adrese Účtárny z konfigurace.
          cardUrl: trustedCardUrl(config, remote),
          status: 'pending',
          expiresAt: remote.expiresAt ?? expiresAt,
        },
      });
    });
    console.log(
      `[uctarna] Založen požadavek ${remote.id} (uživatel ${userId}, ${amountCzk} Kč, ` +
        `VS ${remote.variableSymbol})`,
    );
    return NextResponse.json({ request: toView(created, now) }, { status: 201 });
  } catch (err) {
    if (err instanceof TooManyOpenRequestsError) {
      // Souběžné založení strop naplnilo dřív – požadavek navíc v Účtárně zrušit.
      await cancelPaymentRequest(config, remote.id).catch(() => undefined);
      return NextResponse.json(
        { error: t('tooManyPendingPayments', { max: MAX_OPEN_REQUESTS }) },
        { status: 409 },
      );
    }
    // Bez lokálního záznamu by se platba neměla komu připsat – uživatel VS
    // neuvidí a požadavek se v Účtárně zruší (při neúspěchu sám vyprší).
    console.error(`[uctarna] Uložení požadavku ${remote.id} selhalo:`, err);
    await cancelPaymentRequest(config, remote.id).catch(() => undefined);
    return NextResponse.json({ error: t('serverError') }, { status: 500 });
  }
}
