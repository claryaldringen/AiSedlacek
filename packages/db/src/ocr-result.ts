import type { PrismaClient } from '@prisma/client';
import type { StructuredOcrResult } from '@ai-sedlacek/shared';

function isUniqueViolation(e: unknown): boolean {
  return (
    typeof e === 'object' && e !== null && 'code' in e && (e as { code: unknown }).code === 'P2002'
  );
}

/**
 * Kolikrát se transakce nejvýš provede při kolizi čísla verze (P2002). Každý
 * neúspěch znamená cizí potvrzený zápis verze – stejný strop pro regeneraci i reparse.
 */
export const OCR_RESULT_MAX_ATTEMPTS = 5;

/**
 * Nové zpracování (placené volání modelu), ze kterého výsledek pochází. Zapisuje
 * se k dokumentu místo metadat předchozího zpracování.
 */
export interface OcrResultProcessing {
  /** Surový výstup modelu (u dávek výstup celé dávky). */
  rawResponse: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  processingTimeMs: number;
  /** Kredity skutečně odečtené za výsledek (BIL-11); null = odečet neznámý. */
  chargedCredits: number | null;
  /** Značka jobu, který dokument přepsal (`Document.batchId`). */
  batchId: string;
}

export interface ApplyOcrResultParams {
  documentId: string;
  result: StructuredOcrResult;
  /**
   * Jazyk překladu, který se přepíše (nebo založí). Určuje ho volající – pole
   * `result.translationLanguage` se tu nečte (výstup modelu není důvěryhodný).
   */
  language: string;
  /**
   * Vyplněné = výsledek nového volání modelu (regenerace): přepíšou se i metadata
   * dokumentu (`rawResponse`, model, tokeny, čas, `chargedCredits`, `batchId`)
   * a u překladu se vždy nastaví model nového zpracování a vynulují tokeny
   * a `chargedCredits` (překlad je součástí OCR, cena je u dokumentu).
   * Vynechané = jiné čtení už uloženého výstupu (reparse): metadata dokumentu se
   * nemění a nic se neúčtuje. Metadata překladu se mění jen tehdy, když se jeho
   * text skutečně přepíše (nebo překlad vzniká): text pak pochází z OCR odpovědi
   * dokumentu, takže dostane model dokumentu a tokeny i `chargedCredits` dřívější
   * retranslace se vynulují. Ledger (`TokenTransaction`) zůstává – zaplacená
   * retranslace je dál v ceně svazku, jen se nezobrazuje u textu, který z ní není.
   */
  processing?: OcrResultProcessing;
}

/**
 * Zapíše výsledek OCR do EXISTUJÍCÍHO dokumentu (DAT-1) – dokument se nikdy nemaže
 * ani nevytváří znovu, takže zůstane historie verzí i překlady v jiných jazycích.
 * Společné pro regeneraci ve workeru a reparse ve webu.
 *
 * V jedné transakci:
 *  - předchozí `transcription`, `context` (jen neprázdný) a `translation:<jazyk>`
 *    (jen pole, která se mění) a neprázdný vlastní kontext přepisovaného překladu (`context:<jazyk>`,
 *    i když se text překladu nemění – kontext se nuluje vždy) uloží jako verze se
 *    zdrojem `ai_regenerate`, s čísly navazujícími na poslední verzi dokumentu.
 *    Verze nese model, který přepisovaný obsah vytvořil – ne model nového
 *    zpracování: u `transcription` a `context` dosavadní `Document.model`,
 *    u `translation:<jazyk>` a `context:<jazyk>` dosavadní `Translation.model`
 *    (bez něj model dokumentu). Čte se ve stejné transakci jako obsah,
 *  - přepíše přepis, jazyk a kontext dokumentu (a metadata, viz `processing`),
 *  - upsertne překlad v jazyce `language`; jeho per-jazykový `context`
 *    a `glossaryJson` vynuluje, aby se zobrazil nový kontext a glosář dokumentu,
 *  - nahradí glosář.
 * Překlady v ostatních jazycích zůstávají beze změny.
 *
 * Číslo verze se alokuje uvnitř transakce; při kolizi se souběžným zápisem verze
 * (P2002 na `[documentId, version]`) se celá transakce zopakuje (nejvýš
 * `OCR_RESULT_MAX_ATTEMPTS` pokusů, pak chybu propustí).
 *
 * Vlastnictví dokumentu neověřuje – to je na volajícím. Klient se předává
 * parametrem (modul nezávisí na `./client`), volající dává svou instanci Prismy.
 */
export async function applyOcrResultToDocument(
  db: Pick<PrismaClient, '$transaction'>,
  params: ApplyOcrResultParams,
): Promise<{ id: string }> {
  const { documentId, result, language, processing } = params;

  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        const current = await tx.document.findUniqueOrThrow({
          where: { id: documentId },
          select: {
            transcription: true,
            context: true,
            model: true,
            translations: {
              where: { language },
              select: { text: true, context: true, model: true },
            },
          },
        });

        // Verze nese model, který přepisovaný obsah vytvořil (ne model nového zpracování).
        const documentModel = current.model ?? undefined;
        const currentTranslation = current.translations[0];
        const translationModel = currentTranslation?.model ?? documentModel;

        const previous: { field: string; content: string; model: string | undefined }[] = [];
        if (current.transcription !== result.transcription) {
          previous.push({
            field: 'transcription',
            content: current.transcription,
            model: documentModel,
          });
        }
        // Prázdný předchozí kontext není co obnovovat – jako verze se neukládá.
        if (current.context && current.context !== result.context) {
          previous.push({ field: 'context', content: current.context, model: documentModel });
        }
        if (currentTranslation && currentTranslation.text !== result.translation) {
          previous.push({
            field: `translation:${language}`,
            content: currentTranslation.text,
            model: translationModel,
          });
        }
        // Vlastní kontext překladu se níže nuluje (zobrazí se nový kontext dokumentu).
        // Může nést ruční úpravu nebo placenou opravu (fix-contexts) – jde do historie.
        if (currentTranslation?.context) {
          previous.push({
            field: `context:${language}`,
            content: currentTranslation.context,
            model: translationModel,
          });
        }

        if (previous.length > 0) {
          const last = await tx.documentVersion.findFirst({
            where: { documentId },
            orderBy: { version: 'desc' },
            select: { version: true },
          });
          const firstVersion = (last?.version ?? 0) + 1;
          await tx.documentVersion.createMany({
            data: previous.map((v, i) => ({
              documentId,
              version: firstVersion + i,
              field: v.field,
              content: v.content,
              source: 'ai_regenerate',
              model: v.model,
            })),
          });
        }

        await tx.document.update({
          where: { id: documentId },
          data: {
            transcription: result.transcription,
            detectedLanguage: result.detectedLanguage,
            context: result.context,
            ...(processing
              ? {
                  rawResponse: processing.rawResponse,
                  model: processing.model,
                  inputTokens: processing.inputTokens,
                  outputTokens: processing.outputTokens,
                  processingTimeMs: processing.processingTimeMs,
                  // Cena aktuálního výsledku – předchozí zpracování zůstává v ledgeru svazku
                  chargedCredits: processing.chargedCredits,
                  batchId: processing.batchId,
                }
              : {}),
          },
        });

        // Odkud text překladu po zápisu pochází: z nového zpracování, nebo (reparse)
        // z uložené OCR odpovědi dokumentu – tedy z modelu dokumentu.
        const newTranslationModel = processing ? processing.model : current.model;
        // Reparse, který text překladu nemění, nechává jeho metadata (retranslace
        // je dál autorem zobrazeného textu).
        const translationReplaced =
          processing !== undefined || currentTranslation?.text !== result.translation;

        await tx.translation.upsert({
          where: { documentId_language: { documentId, language } },
          update: {
            text: result.translation,
            ...(translationReplaced
              ? {
                  model: newTranslationModel,
                  inputTokens: null,
                  outputTokens: null,
                  // Překlad je teď součástí OCR (cena v Document.chargedCredits) – odečet
                  // dřívější retranslace by se u něj jinak dál zobrazoval (BIL-11).
                  // Null s nulovými tokeny UI neodhaduje (documentCharge → žádná cena).
                  chargedCredits: null,
                }
              : {}),
            context: null,
            glossaryJson: null,
          },
          create: {
            documentId,
            language,
            text: result.translation,
            ...(newTranslationModel ? { model: newTranslationModel } : {}),
          },
        });

        await tx.glossaryEntry.deleteMany({ where: { documentId } });
        await tx.glossaryEntry.createMany({
          data: result.glossary.map((g) => ({
            documentId,
            term: g.term,
            definition: g.definition,
          })),
        });

        return { id: documentId };
      });
    } catch (e) {
      if (isUniqueViolation(e) && attempt < OCR_RESULT_MAX_ATTEMPTS) continue;
      throw e;
    }
  }
}
