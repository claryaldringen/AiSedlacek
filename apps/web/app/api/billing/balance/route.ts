import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { prisma } from '@/lib/infrastructure/db';
import { getCreditState, czkToTokens } from '@/lib/infrastructure/billing';
import { isUctarnaEnabled } from '@/lib/infrastructure/uctarna';

export async function GET(): Promise<Response> {
  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  // `reserved` = kredit rezervovaný pro právě běžící placené akce (BIL-1);
  // nové akce můžou čerpat jen `available`.
  const { balance, reserved, available } = await getCreditState(userId);

  const transactions = await prisma.tokenTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  // Price info: tokens per 100 CZK (1 CZK = 100 halire)
  const tokensPer100Czk = czkToTokens(100 * 100);

  // Dobíjení (převod / QR i karta) jde přes Účtárnu; bez její konfigurace
  // stránka dobíjení řekne, že platby nejsou dostupné.
  const topUpEnabled = isUctarnaEnabled();

  return Response.json({
    balance,
    reserved,
    available,
    tokensPer100Czk,
    topUpEnabled,
    transactions,
  });
}
