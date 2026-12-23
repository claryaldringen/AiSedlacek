import { NextResponse } from 'next/server';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getTokenBalance } from '@/lib/infrastructure/billing';
import { rateLimit } from '@/lib/infrastructure/rate-limit';
import { checkUserPayments, listPaymentRequests } from '@/lib/infrastructure/uctarna-payments';
import { getUctarnaConfig } from '@/lib/infrastructure/uctarna';

/** Jedno ověření uživatele za tuto dobu – stránka se ptá průběžně sama. */
const CHECK_INTERVAL_MS = 5_000;

/**
 * Ověření plateb na vyžádání: zeptá se Účtárny na stav nezaplacených požadavků
 * uživatele a zaplacené připíše. Pojistka pro nedoručený webhook – pravdu má
 * vždy dotaz na stav. Vrací jen kódy chyb, text skládá UI ve svém jazyce.
 */
export async function POST(): Promise<NextResponse> {
  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  const config = getUctarnaConfig();
  if (!config) {
    return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  }

  const limit = rateLimit(`bank-payment-check:${userId}`, 1, CHECK_INTERVAL_MS);
  if (!limit.ok) {
    return NextResponse.json(
      { error: 'rate_limited', retryAfterSeconds: limit.retryAfterSeconds },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    );
  }

  const summary = await checkUserPayments(config, userId);
  const [requests, balance] = await Promise.all([
    listPaymentRequests(userId),
    getTokenBalance(userId),
  ]);

  return NextResponse.json({
    credited: summary.credited,
    // Účtárna u části požadavků neodpověděla – stav může být neaktuální.
    incomplete: summary.failed > 0,
    balance,
    requests,
  });
}
