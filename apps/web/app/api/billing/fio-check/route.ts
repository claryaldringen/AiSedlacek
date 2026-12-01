import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import {
  createTransaction,
  czkToTokens,
  getTokenBalance,
  generateVariableSymbol,
} from '@/lib/infrastructure/billing';
import { rateLimit } from '@/lib/infrastructure/rate-limit';
import { FIO_MIN_INTERVAL_MS, getFioTransactions } from '@/lib/infrastructure/fio-statement';

/**
 * Ověření bankovního převodu: najde ve výpisu Fio příchozí platby
 * s variabilním symbolem uživatele a připíše za ně kredit (každý pohyb jednou –
 * `referenceId` = `fio-<ID pohybu>`).
 *
 * Výpis se bere přes /periods/ (pevné okno), ne /last/: /last/ posouvá zarážku
 * sdíleného tokenu, takže dotaz jednoho uživatele „přečetl“ a přeskočil platbu
 * jiného uživatele a ta se nikdy nepřipsala.
 */
export async function POST(): Promise<NextResponse> {
  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  const fioToken = process.env.FIO_API_TOKEN;
  if (!fioToken) {
    return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  }

  // Jeden uživatel nejvýš jedno ověření za 30 s (UI ukazuje odpočet).
  const limit = rateLimit(`fio-check:${userId}`, 1, FIO_MIN_INTERVAL_MS);
  if (!limit.ok) {
    return NextResponse.json(
      { error: 'rate_limited', retryAfterSeconds: limit.retryAfterSeconds },
      { status: 429 },
    );
  }

  // Ensure user has a numeric variable symbol
  let user = await prisma.user.findUnique({
    where: { id: userId },
    select: { variableSymbol: true },
  });
  if (!user?.variableSymbol) {
    const vs = await generateVariableSymbol();
    await prisma.user.update({ where: { id: userId }, data: { variableSymbol: vs } });
    user = { variableSymbol: vs };
  }
  const variableSymbol = user.variableSymbol;

  const statement = await getFioTransactions(fioToken);
  if (!statement.ok) {
    if (statement.reason === 'rate_limited') {
      return NextResponse.json(
        { error: 'rate_limited', retryAfterSeconds: statement.retryAfterSeconds },
        { status: 429 },
      );
    }
    return NextResponse.json({ error: 'bank_unavailable' }, { status: 502 });
  }

  const payments = statement.transactions.filter(
    (tx) =>
      tx.amount > 0 &&
      tx.variableSymbol !== null &&
      /^\d{1,10}$/.test(tx.variableSymbol) &&
      Number(tx.variableSymbol) === variableSymbol,
  );

  // Kredit se počítá z korun – platbu v jiné měně (jiný účet, chybná konfigurace)
  // nepřipisovat automaticky, jinak by se eura počítala jako koruny.
  const czkPayments = payments.filter((tx) => {
    if (tx.currency === 'CZK') return true;
    console.warn(`[fio] Pohyb ${tx.id} v měně ${tx.currency ?? '?'} se automaticky nepřipisuje`);
    return false;
  });

  // createTransaction je idempotentní (u existujícího referenceId vrátí původní
  // záznam), takže by sám nerozlišil novou platbu od dříve připsané – „připsáno“
  // se proto počítá jen z plateb, které ještě v ledgeru nejsou.
  const referenceIds = czkPayments.map((tx) => `fio-${tx.id}`);
  const alreadyCredited = new Set(
    referenceIds.length === 0
      ? []
      : (
          await prisma.tokenTransaction.findMany({
            where: { userId, referenceId: { in: referenceIds } },
            select: { referenceId: true },
          })
        ).map((t) => t.referenceId),
  );

  let credited = 0;
  for (const tx of czkPayments) {
    const referenceId = `fio-${tx.id}`;
    if (alreadyCredited.has(referenceId)) continue;

    const amountHalire = Math.round(tx.amount * 100);
    await createTransaction({
      userId,
      type: 'topup_bank',
      amount: czkToTokens(amountHalire),
      amountCzk: amountHalire,
      description: `Bankovní převod: ${tx.amount.toFixed(0)} Kč`,
      referenceId,
    });
    credited++;
  }

  const balance = await getTokenBalance(userId);
  return NextResponse.json({ credited, balance });
}
