import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { applyOcrResultToDocument } from '@ai-sedlacek/db/ocr-result';
import { parseOcrJson } from '@ai-sedlacek/ocr';
import { isTranslationLanguage } from '@ai-sedlacek/shared';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';

type RouteContext = { params: Promise<{ id: string }> };

// Kolikrát se zápis nejvýš zkusí při kolizi čísla verze se souběžným zápisem.
const MAX_ATTEMPTS = 5;

/**
 * Re-parse a document from its stored rawResponse without calling the LLM again.
 * Returns the updated document if successful, or 422 if parsing still fails.
 */
export async function POST(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  const doc = await prisma.document.findUnique({
    where: { id },
    include: { page: { select: { id: true, userId: true } } },
  });

  if (!doc || doc.page.userId !== userId) {
    return NextResponse.json({ error: t('documentNotFound') }, { status: 404 });
  }

  if (!doc.rawResponse) {
    return NextResponse.json({ error: t('noRawResponse') }, { status: 422 });
  }

  let parsed;
  try {
    parsed = parseOcrJson(doc.rawResponse);
  } catch (err) {
    // Chyba parseru cituje kus uloženého výstupu modelu (u dávek i jiných stránek)
    // – jen do logu.
    console.error('[reparse] Parsování rawResponse selhalo:', id, err);
    return NextResponse.json({ error: t('reparseFailed') }, { status: 422 });
  }

  // Jazyk z výstupu modelu není důvěryhodný vstup – jen podporované jazyky,
  // jinak by vznikl překlad v jazyce, který UI neumí zobrazit.
  // Worker ukládá překlad z OCR pod jazykem jobu bez ohledu na to, co model
  // ohlásí – reparse proto zapisuje do překladu, který u dokumentu už je:
  // do ohlášeného jazyka, pokud existuje, jinak do nejstaršího (ten z OCR).
  // Jinak by text skončil pod cizím jazykem a přepsal jiný překlad.
  const existing = await prisma.translation.findMany({
    where: { documentId: id },
    select: { language: true },
    orderBy: { createdAt: 'asc' },
  });
  const reported = isTranslationLanguage(parsed.translationLanguage)
    ? parsed.translationLanguage
    : null;
  const lang =
    (reported && existing.some((tr) => tr.language === reported) ? reported : null) ??
    existing[0]?.language ??
    reported ??
    'cs';
  const model = doc.model ?? undefined;

  // Stejný zápis jako regenerace ve workeru (applyOcrResultToDocument): verze
  // předchozího obsahu i zápis v jedné transakci – při selhání uprostřed nesmí
  // zůstat verze bez změny ani nový přepis se starým překladem. Bez `processing`:
  // metadata zpracování ani `chargedCredits` se nemění, reparse nic nestojí.
  await applyOcrResultToDocument(prisma, {
    documentId: id,
    result: parsed,
    language: lang,
    // Reparse přepisuje i ručně upravený obsah – předchozí stav jde do historie
    // s modelem uloženého dokumentu (žádné nové volání modelu neproběhlo).
    versionModel: model,
    versionEmptyContext: false,
    maxAttempts: MAX_ATTEMPTS,
  });

  // Mark page as done – archivovanou („smazanou") stránku nechat archivovanou.
  await prisma.page.updateMany({
    where: { id: doc.page.id, status: { not: 'archived' } },
    data: { status: 'done', errorMessage: null },
  });

  return NextResponse.json({ ok: true, reparsed: true });
}
