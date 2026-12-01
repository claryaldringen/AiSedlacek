import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import {
  createTransaction,
  czkToTokens,
  getTokenBalance,
  ensureVariableSymbol,
} from '@/lib/infrastructure/billing';
import { rateLimit, releaseRateLimit } from '@/lib/infrastructure/rate-limit';
import {
  FIO_MIN_INTERVAL_MS,
  getFioTransactions,
  pragueDate,
} from '@/lib/infrastructure/fio-statement';
import { reportOnce, userBankPayments } from '@/lib/infrastructure/fio-payments';

/** `TokenTransaction.amount` je Int (int4) – větší kredit nejde zapsat. */
const MAX_LEDGER_AMOUNT = 2_147_483_647;

function formatHalire(halire: number): string {
  return halire % 100 === 0 ? String(halire / 100) : (halire / 100).toFixed(2);
}

/**
 * Ověření bankovního převodu: najde ve výpisu Fio příchozí platby
 * s variabilním symbolem uživatele a připíše za ně kredit (každý pokyn jednou –
 * `referenceId` = `fio-pokyn-<ID pokynu>`, u pohybu bez pokynu `fio-<ID pohybu>`).
 *
 * Výpis se bere přes /periods/ (pevné okno), ne /last/: /last/ posouvá zarážku
 * sdíleného tokenu, takže dotaz jednoho uživatele „přečetl“ a přeskočil platbu
 * jiného uživatele a ta se nikdy nepřipsala.
 *
 * Páruje se jen podle VS – účet proto musí sloužit jen k dobíjení kreditu
 * (docs/deployment.md). Platby z doby před registrací uživatele se nepřipisují:
 * VS mu tehdy nepatřil (překlep plátce, cizí platba).
 */
export async function POST(): Promise<NextResponse> {
  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  const fioToken = process.env.FIO_API_TOKEN;
  if (!fioToken) {
    return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  }

  // Jeden uživatel nejvýš jedno ověření za interval tokenu (UI ukazuje odpočet).
  const limitKey = `fio-check:${userId}`;
  const limit = rateLimit(limitKey, 1, FIO_MIN_INTERVAL_MS);
  if (!limit.ok) {
    return NextResponse.json(
      { error: 'rate_limited', retryAfterSeconds: limit.retryAfterSeconds },
      { status: 429 },
    );
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { variableSymbol: true, createdAt: true },
  });
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const variableSymbol = user.variableSymbol ?? (await ensureVariableSymbol(userId));

  const statement = await getFioTransactions(fioToken);
  if (!statement.ok) {
    if (statement.reason === 'rate_limited') {
      // Banky se nikdo neptal – uživatelův pokus nepočítat, jinak by čekal dvakrát.
      releaseRateLimit(limitKey, limit.windowId);
      return NextResponse.json(
        { error: 'rate_limited', retryAfterSeconds: statement.retryAfterSeconds },
        { status: 429 },
      );
    }
    return NextResponse.json({ error: 'bank_unavailable' }, { status: 502 });
  }

  const payments = userBankPayments(statement.transactions, variableSymbol);
  const notBefore = pragueDate(user.createdAt.getTime());

  // createTransaction je idempotentní (u existujícího referenceId vrátí původní
  // záznam), takže by sám nerozlišil novou platbu od dříve připsané – „připsáno“
  // se proto počítá jen z plateb, které ještě v ledgeru nejsou.
  const referenceIds = payments.flatMap((p) => p.referenceIds);
  const creditedHalire = new Map<string, number>();
  if (referenceIds.length > 0) {
    const ledger = await prisma.tokenTransaction.findMany({
      where: { userId, referenceId: { in: referenceIds } },
      select: { referenceId: true, amountCzk: true },
    });
    for (const row of ledger) {
      if (row.referenceId) creditedHalire.set(row.referenceId, row.amountCzk ?? 0);
    }
  }

  let credited = 0;
  let failed = 0;
  for (const payment of payments) {
    const ref = payment.referenceId;
    // Víc příchozích pohybů jednoho pokynu = duplicitní zaúčtování, které Fio
    // stornuje – připsat nejvýš jeden pohyb, ať se kredit nepřipíše dvakrát.
    const creditable = Math.min(payment.netHalire, payment.maxIncomingHalire);
    const credits = payment.referenceIds.filter((r) => creditedHalire.has(r));
    if (credits.length > 0) {
      const already = credits.reduce((sum, r) => sum + (creditedHalire.get(r) ?? 0), 0);
      if (already !== creditable) {
        // Typicky storno po připsání – kredit se automaticky neodebírá (zůstatek
        // nesmí do minusu). Na okraji okna výpisu může jít i o neúplný pokyn.
        reportOnce(`${userId}:${ref}:${already}:${creditable}`, () =>
          console.error(
            `[fio] Platba ${ref} (uživatel ${userId}): připsáno ${formatHalire(already)} Kč, ` +
              `podle výpisu ${formatHalire(creditable)} Kč – ověřit ve výpisu Fio a vyřešit ručně`,
          ),
        );
      }
      continue;
    }
    if (creditable <= 0) continue; // stornovaná platba
    if (payment.netHalire > payment.maxIncomingHalire) {
      reportOnce(`${userId}:${ref}:duplicate`, () =>
        console.warn(
          `[fio] Platba ${ref} má víc příchozích pohybů (pravděpodobně duplicitní zaúčtování, ` +
            `které Fio stornuje) – připisuje se ${formatHalire(creditable)} Kč`,
        ),
      );
    }

    if (payment.mixedVariableSymbols) {
      // Pokyn obsahuje i příchozí platbu s cizím VS – celý součet uživateli nepatří.
      reportOnce(`${userId}:${ref}:mixed`, () =>
        console.error(
          `[fio] Platba ${ref} obsahuje pohyby s různými VS (uživatel ${userId}) – vyřešit ručně`,
        ),
      );
      continue;
    }

    if (payment.currency !== 'CZK') {
      // Kredit se počítá z korun – jinou měnu nepřipisovat, eura by se počítala jako koruny.
      reportOnce(`${userId}:${ref}:currency`, () =>
        console.warn(
          `[fio] Platba ${ref} v měně ${payment.currency ?? '?'} se automaticky nepřipisuje`,
        ),
      );
      continue;
    }
    if (!payment.date || payment.date < notBefore) {
      reportOnce(`${userId}:${ref}:date`, () =>
        console.warn(
          `[fio] Platba ${ref} z ${payment.date ?? '?'} je starší než účet uživatele ${userId} ` +
            `(${notBefore}) – nepřipisuje se automaticky`,
        ),
      );
      continue;
    }

    const tokens = czkToTokens(creditable);
    if (!Number.isSafeInteger(tokens) || tokens > MAX_LEDGER_AMOUNT) {
      reportOnce(`${userId}:${ref}:overflow`, () =>
        console.error(
          `[fio] Platba ${ref} (${formatHalire(creditable)} Kč, uživatel ${userId}) ` +
            'přesahuje rozsah ledgeru – připsat ručně',
        ),
      );
      continue;
    }

    // Každá platba zvlášť: chyba jedné nesmí zablokovat připsání ostatních.
    try {
      await createTransaction({
        userId,
        type: 'topup_bank',
        amount: tokens,
        amountCzk: creditable,
        description: `Bankovní převod: ${formatHalire(creditable)} Kč`,
        referenceId: ref,
      });
      credited++;
    } catch (err) {
      failed++;
      console.error(`[fio] Připsání platby ${ref} selhalo:`, err);
    }
  }

  const balance = await getTokenBalance(userId);
  if (failed > 0) {
    return NextResponse.json({ error: 'credit_failed', credited, balance }, { status: 500 });
  }
  // Další ověření tohoto uživatele projde až po intervalu – UI podle toho ukáže odpočet.
  const nextCheckInSeconds = Math.ceil(FIO_MIN_INTERVAL_MS / 1000);
  return NextResponse.json({ credited, balance, nextCheckInSeconds });
}
