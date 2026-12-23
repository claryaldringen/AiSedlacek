import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { parseOcrJson } from '@ai-sedlacek/ocr';
import { isTranslationLanguage } from '@ai-sedlacek/shared';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';

type RouteContext = { params: Promise<{ id: string }> };

// Číslo verze se alokuje v transakci; při kolizi se souběžným zápisem verze
// (P2002 na [documentId, version]) se celá transakce zopakuje – jako ve workeru.
const MAX_ATTEMPTS = 5;

function isUniqueViolation(e: unknown): boolean {
  return (
    typeof e === 'object' && e !== null && 'code' in e && (e as { code: unknown }).code === 'P2002'
  );
}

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

  // Stejně jako regenerace ve workeru (regenerateDocumentResult): verze
  // předchozího obsahu i zápis v jedné transakci – při selhání uprostřed nesmí
  // zůstat verze bez změny ani nový přepis se starým překladem. `chargedCredits`
  // se nemění, reparse nic nestojí.
  for (let attempt = 1; ; attempt++) {
    try {
      await prisma.$transaction(async (tx) => {
        const current = await tx.document.findUniqueOrThrow({
          where: { id },
          select: {
            transcription: true,
            context: true,
            translations: { where: { language: lang }, select: { text: true, context: true } },
          },
        });

        // Reparse přepisuje i ručně upravený obsah – předchozí stav jde do historie.
        const previous: { field: string; content: string }[] = [];
        if (current.transcription !== parsed.transcription) {
          previous.push({ field: 'transcription', content: current.transcription });
        }
        if (current.context && current.context !== parsed.context) {
          previous.push({ field: 'context', content: current.context });
        }
        const currentTranslation = current.translations[0];
        if (currentTranslation && currentTranslation.text !== parsed.translation) {
          previous.push({ field: `translation:${lang}`, content: currentTranslation.text });
        }
        // Vlastní kontext překladu se níže nuluje – může nést ruční úpravu nebo
        // placenou opravu (fix-contexts), proto jde do historie.
        if (currentTranslation?.context) {
          previous.push({ field: `context:${lang}`, content: currentTranslation.context });
        }

        if (previous.length > 0) {
          const last = await tx.documentVersion.findFirst({
            where: { documentId: id },
            orderBy: { version: 'desc' },
            select: { version: true },
          });
          const firstVersion = (last?.version ?? 0) + 1;
          await tx.documentVersion.createMany({
            data: previous.map((v, i) => ({
              documentId: id,
              version: firstVersion + i,
              field: v.field,
              content: v.content,
              source: 'ai_regenerate',
              model,
            })),
          });
        }

        await tx.document.update({
          where: { id },
          data: {
            transcription: parsed.transcription,
            detectedLanguage: parsed.detectedLanguage,
            context: parsed.context,
          },
        });
        // Per-jazykový kontext a glosář překladu se nulují – jinak by UI dál
        // ukazovalo starý přeložený kontext a glosář místo nově naparsovaných.
        await tx.translation.upsert({
          where: { documentId_language: { documentId: id, language: lang } },
          update: { text: parsed.translation, context: null, glossaryJson: null },
          create: { documentId: id, language: lang, text: parsed.translation },
        });
        await tx.glossaryEntry.deleteMany({ where: { documentId: id } });
        await tx.glossaryEntry.createMany({
          data: parsed.glossary.map((g) => ({
            documentId: id,
            term: g.term,
            definition: g.definition,
          })),
        });
      });
      break;
    } catch (e) {
      if (isUniqueViolation(e) && attempt < MAX_ATTEMPTS) continue;
      throw e;
    }
  }

  // Mark page as done – archivovanou („smazanou") stránku nechat archivovanou.
  await prisma.page.updateMany({
    where: { id: doc.page.id, status: { not: 'archived' } },
    data: { status: 'done', errorMessage: null },
  });

  return NextResponse.json({ ok: true, reparsed: true });
}
