import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { prisma } from '@/lib/infrastructure/db';
import { getCreditState, ensureVariableSymbol, czkToTokens } from '@/lib/infrastructure/billing';

export async function GET(): Promise<Response> {
  const authResult = await getAuthenticatedUserId();
  if (authResult.error) return authResult.error;
  const { userId } = authResult;

  // `reserved` = kredit rezervovaný pro právě běžící placené akce (BIL-1);
  // nové akce můžou čerpat jen `available`.
  const { balance, reserved, available } = await getCreditState(userId);

  const variableSymbol = await ensureVariableSymbol(userId);

  const transactions = await prisma.tokenTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  // Price info: tokens per 100 CZK (1 CZK = 100 halire)
  const tokensPer100Czk = czkToTokens(100 * 100);

  const fioEnabled = !!process.env.FIO_API_TOKEN;

  return Response.json({
    balance,
    reserved,
    available,
    variableSymbol,
    tokensPer100Czk,
    fioEnabled,
    transactions,
  });
}
