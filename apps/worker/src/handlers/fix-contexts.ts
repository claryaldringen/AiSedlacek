/**
 * Worker handler for fixing document-level contexts against collection context.
 */

import { BILLING_FAILED_MESSAGE, createBilledMessage } from '../lib/billed-message';
import { prisma } from '@ai-sedlacek/db';
import { chargedReferenceIds } from '@ai-sedlacek/db/billing';
import { describeJobError } from '../lib/job-error';
import {
  FIX_CONTEXT_SKIPPED_NOTE,
  LLM_MAX_TOKENS,
  TEXT_MODEL,
  type JobErrorCode,
} from '@ai-sedlacek/shared';
import { errorsKeepingReclaimMarkers } from '../lib/reclaim';
import { isShuttingDown, requeueForShutdown } from '../lib/shutdown';

// Poznámka k dokumentu, který opakovaný běh přeskočil (FIX_CONTEXT_SKIPPED_NOTE) –
// výsledek předchozího běhu (i případná chyba, např. useknutý výstup po
// vyúčtování) se tak neztratí a UI podle ní spočítá přeskočené dokumenty.
export { FIX_CONTEXT_SKIPPED_NOTE };

/**
 * Poznámka k dokumentu, jehož kontext uživatel během běhu jobu ručně upravil –
 * ruční úprava má přednost, oprava od modelu se neuloží (spotřeba je zaúčtovaná).
 */
export const FIX_CONTEXT_CHANGED_NOTE =
  'kontext byl mezitím ručně upraven – oprava se neuložila, ruční úprava zůstala';

const SAVE_MAX_ATTEMPTS = 3;

function isUniqueViolation(e: unknown): boolean {
  return (
    typeof e === 'object' && e !== null && 'code' in e && (e as { code: unknown }).code === 'P2002'
  );
}

/**
 * Zapíše opravený kontext – jen pokud kontext v DB pořád odpovídá stavu, ze
 * kterého job vycházel (dokumenty se načítají na začátku a job běží i desítky
 * minut). V jedné transakci podmíněný zápis `updateMany where context = výchozí`
 * (podmínku vyhodnotí Postgres po zamčení řádku) a verze s předchozím kontextem.
 * Kolize čísla verze (P2002) transakci vrátí a zopakuje.
 *
 * @returns false, pokud se kontext mezitím změnil (nic se nezapsalo)
 */
async function saveFixedContext(
  documentId: string,
  baseContext: string,
  newContext: string,
  model: string,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        const { count } = await tx.document.updateMany({
          where: { id: documentId, context: baseContext },
          data: { context: newContext },
        });
        if (count === 0) return false;

        const last = await tx.documentVersion.findFirst({
          where: { documentId },
          orderBy: { version: 'desc' },
          select: { version: true },
        });
        await tx.documentVersion.create({
          data: {
            documentId,
            version: (last?.version ?? 0) + 1,
            field: 'context',
            content: baseContext,
            source: 'ai_regenerate',
            model,
          },
        });
        return true;
      });
    } catch (e) {
      if (isUniqueViolation(e) && attempt < SAVE_MAX_ATTEMPTS) continue;
      throw e;
    }
  }
}

export interface FixContextsJobData {
  collectionId: string;
  userId: string;
}

export async function handleFixContexts(jobId: string, data: FixContextsJobData): Promise<void> {
  const { collectionId, userId } = data;

  await prisma.processingJob.update({
    where: { id: jobId },
    data: { currentStep: 'Načítám svazek a dokumenty…' },
  });

  const collection = await prisma.collection.findUnique({
    where: { id: collectionId },
    include: {
      pages: {
        where: { status: 'done' },
        include: {
          document: { select: { id: true, context: true, transcription: true } },
        },
        orderBy: { order: 'asc' },
      },
    },
  });

  if (!collection || collection.userId !== userId) {
    throw new Error('Svazek nenalezen');
  }

  if (!collection.context) {
    throw new Error('Svazek nemá kontext');
  }

  const documents = collection.pages.filter((p) => p.document !== null).map((p) => p.document!);

  if (documents.length === 0) {
    throw new Error('Žádné zpracované dokumenty');
  }

  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      totalPages: documents.length,
      completedPages: 0,
      currentStep: `Opravuji kontext (0/${documents.length})…`,
    },
  });

  // Opakovaný běh téhož jobu (reclaim po pádu workeru): dokumenty, za jejichž
  // opravu job už zaplatil, se znovu nevolají – vyúčtování by kvůli existujícímu
  // referenceId nic neodečetlo a nové volání by platil provozovatel.
  const paid = await chargedReferenceIds(userId, `fix-context:${jobId}:`);

  let completed = 0; // průběh: zpracované dokumenty (i chybné a přeskočené)
  let succeeded = 0; // opravené v tomto běhu
  let skipped = 0; // zaplacené už v přerušeném běhu
  let failed = 0;
  // Kredit nestačí (insufficient_credit) nebo ho blokuje jiná akce (credit_busy)
  let creditStop: JobErrorCode | null = null;
  // Odečet kreditu selhal (chyba DB) – další dokumenty se nevolají, jinak by
  // model běžel dál na účet provozovatele (stejně jako OCR dávky).
  let billingFailed = false;
  const errors: string[] = [];

  for (const [docIndex, doc] of documents.entries()) {
    const referenceId = `fix-context:${jobId}:${doc.id}`;

    if (paid.has(referenceId)) {
      completed++;
      skipped++;
      errors.push(`Dokument ${doc.id}: ${FIX_CONTEXT_SKIPPED_NOTE}`);
      continue;
    }

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        currentStep: `Opravuji kontext (${completed + 1}/${documents.length})…`,
      },
    });

    try {
      // Rezervace před každým voláním a vyúčtování hned po něm (BIL-1) – spotřeba
      // vznikla, i když se výsledek neuloží. Deterministický referenceId (bez
      // Date.now()) – opakovaný běh jobu neúčtuje tentýž dokument dvakrát.
      const { response, billing } = await createBilledMessage(
        {
          userId,
          jobId,
          referenceId,
          description: `Oprava kontextu dokumentu ${doc.id} [${collection.name}]`,
          collectionId,
        },
        {
          model: TEXT_MODEL,
          maxTokens: LLM_MAX_TOKENS.fixContext,
          messages: [
            {
              role: 'user',
              content: `Máš k dispozici kontext celého díla (svazku) a kontext jednoho konkrétního dokumentu (stránky) z tohoto díla. Kontext dokumentu byl vytvořen bez znalosti kontextu díla a může obsahovat obecné informace o díle, které patří spíše do kontextu svazku.

Tvým úkolem je přepsat kontext dokumentu tak, aby:
1. Neobsahoval informace, které už jsou v kontextu díla (neopakuj je)
2. Obsahoval pouze informace specifické pro tuto konkrétní stránku/folium
3. Pokud je to relevantní, zmínil co je na této stránce (typ obsahu, zajímavosti)
4. Byl stručný a konkrétní

Pokud dokument nemá žádné specifické informace navíc oproti kontextu díla, vrať krátkou větu popisující obsah stránky na základě transkripce.

=== KONTEXT DÍLA (svazku) ===
${collection.context}

=== AKTUÁLNÍ KONTEXT DOKUMENTU ===
${doc.context}

=== TRANSKRIPCE DOKUMENTU (pro orientaci) ===
${doc.transcription.slice(0, 2000)}

Vrať POUZE nový kontext dokumentu v markdown, bez komentáře.`,
            },
          ],
        },
      );

      // Nevyúčtovanou položku zalogoval createBilledMessage (UNBILLED_LLM_CALL);
      // výsledek tohoto dokumentu se ještě uloží, smyčka skončí pod try/catch.
      if (!billing.ok) billingFailed = true;

      // Useknutý (max_tokens) nebo odmítnutý výstup kontext nepřepíše
      if (response.stopReason !== 'end_turn') {
        throw new Error(
          `Model nevrátil kompletní kontext (${response.stopReason ?? 'neznámý důvod'}) – kontext zůstal beze změny`,
        );
      }

      const newContext = response.text;

      let saved = true;
      if (newContext && newContext !== doc.context) {
        saved = await saveFixedContext(doc.id, doc.context, newContext, response.model);
      }

      completed++;
      if (saved) {
        succeeded++;
      } else {
        // Ruční úprava během jobu má přednost – ani úspěch, ani chyba
        console.warn(
          `[Worker:fix-contexts] Context of document ${doc.id} changed during the job – fix discarded`,
        );
        errors.push(`Dokument ${doc.id}: ${FIX_CONTEXT_CHANGED_NOTE}`);
      }
    } catch (err) {
      const described = describeJobError(err);
      if (described.code === 'insufficient_credit' || described.code === 'credit_busy') {
        // Volný kredit nestačí (nebo ho blokuje jiná běžící akce) – zbylé
        // dokumenty se nezpracují. Hotové opravy zůstávají uložené; job se
        // neobnovuje, nové spuštění opraví všechny dokumenty svazku znovu.
        // Opravené jen v tomto běhu – přeskočené (zaplacené v přerušeném běhu)
        // se opravit nemusely, proto se vykazují zvlášť.
        creditStop = described.code;
        errors.push(
          `${described.message} – oprava kontextů zastavena, opraveno ${succeeded} ` +
            `z ${documents.length} dokumentů` +
            (skipped > 0
              ? `, přeskočeno (zpracované už v přerušeném běhu, oprava se tehdy nemusela uložit): ${skipped}`
              : '') +
            '; nové spuštění opraví všechny dokumenty svazku znovu',
        );
        break;
      }
      completed++;
      failed++;
      const message = err instanceof Error ? err.message : 'Chyba';
      errors.push(`Dokument ${doc.id}: ${message}`);
    }

    if (billingFailed) {
      errors.push(BILLING_FAILED_MESSAGE);
      break;
    }

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        completedPages: completed,
        currentStep: `Opravuji kontext (${completed}/${documents.length})…`,
      },
    });

    // Check if job was cancelled
    const jobRecord = await prisma.processingJob.findUnique({
      where: { id: jobId },
      select: { status: true },
    });
    if (jobRecord?.status === 'cancelled') {
      return;
    }

    // Řízené ukončení workeru: zbylé dokumenty dodělá job po restartu (zaplacené
    // přeskočí podle ledgeru). Bez značky reclaimu – viz requeueForShutdown.
    if (isShuttingDown() && docIndex < documents.length - 1) {
      await requeueForShutdown(jobId);
      return;
    }
  }

  // Mark job as completed. Přeskočené dokumenty (zaplacené v přerušeném běhu)
  // nejsou úspěch ani chyba: job, který jen dokončil přeskakování, neskončí
  // chybou, ale chyba bez jediné opravy v tomto běhu ano.
  const allFailed = failed > 0 && succeeded === 0;
  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      status: creditStop || billingFailed || allFailed ? 'error' : 'completed',
      currentStep: billingFailed
        ? 'Odečet kreditu selhal'
        : creditStop === 'credit_busy'
          ? 'Kredit rezervovaný jiným zpracováním'
          : creditStop
            ? 'Nedostatečný kredit'
            : 'Hotovo',
      // Při zastavení kvůli kreditu počet dokumentů opravených v tomto běhu (UI ho
      // ukáže v hlášce, přeskočené spočítá z poznámek v errors), jinak průběh
      // včetně chybných a přeskočených
      completedPages: creditStop ? succeeded : completed,
      errors: await errorsKeepingReclaimMarkers(jobId, errors),
      // Kód pro lokalizovanou hlášku v UI (dobít kredit / spustit znovu později)
      ...(creditStop ? { errorCode: creditStop } : {}),
    },
  });
}
