import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { isBlankPage } from '@/lib/infrastructure/blank-detection';
import { getStorage, storageKeyFromImageUrl } from '@/lib/adapters/storage';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { withSharpLimit } from '@/lib/infrastructure/sharp-limit';

// Každá stránka = čtení souboru z disku a dekódování sharpem v jednom requestu.
// UI posílá všechny čekající stránky svazku najednou, proto je strop nad běžnou
// velikostí svazku.
const MAX_PAGE_IDS = 1000;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: t('invalidJson') }, { status: 400 });
  }

  const { pageIds } = (body ?? {}) as { pageIds?: unknown };
  if (
    !Array.isArray(pageIds) ||
    pageIds.length === 0 ||
    !pageIds.every((pid): pid is string => typeof pid === 'string')
  ) {
    return NextResponse.json({ error: t('missingPageIds') }, { status: 400 });
  }
  if (pageIds.length > MAX_PAGE_IDS) {
    return NextResponse.json(
      { error: t('tooManyPageIds', { max: MAX_PAGE_IDS }) },
      { status: 400 },
    );
  }

  const pages = await prisma.page.findMany({
    where: { id: { in: pageIds }, userId, status: 'pending' },
    select: { id: true, imageUrl: true },
  });

  const results: { pageId: string; blank: boolean }[] = [];

  for (const page of pages) {
    try {
      const storage = getStorage();
      const buffer = await storage.read(storageKeyFromImageUrl(page.imageUrl));
      // Dekódování skenu sdílí rozpočet sharpu s uploadem (paměť web procesu).
      const blank = await withSharpLimit(() => isBlankPage(buffer));

      if (blank) {
        await prisma.page.update({
          where: { id: page.id },
          data: { status: 'blank' },
        });
      }

      results.push({ pageId: page.id, blank });
    } catch {
      results.push({ pageId: page.id, blank: false });
    }
  }

  return NextResponse.json({ results });
}
