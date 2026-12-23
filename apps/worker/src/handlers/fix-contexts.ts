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
  buildFixDocumentContextPrompt,
  isTranslationLanguage,
  type JobErrorCode,
  type TranslationLanguage,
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
 * Zapíše opravený kontext do všech míst cíle – do každého jen pokud tam kontext
 * pořád odpovídá stavu, ze kterého job vycházel (dokumenty se načítají na začátku
 * a job běží i desítky minut): podmíněný zápis `updateMany where context = výchozí`
 * (podmínku vyhodnotí Postgres po zamčení řádku) a verze s předchozím kontextem.
 * Všechna místa v jedné transakci – po pádu workeru nezůstane zapsaná jen část
 * (opakovaný běh zaplacený cíl přeskakuje a nedokončil by ji). Kolize čísla verze
 * (P2002) transakci vrátí a zopakuje.
 *
 * Kontext dokumentu se zapisuje do `Document.context` s verzí pole `context`,
 * vlastní kontext překladu do `Translation.context` s verzí `context:<jazyk>`
 * (stejně jako ruční úprava v PATCH dokumentu).
 *
 * @returns místa, kde se kontext mezitím změnil (tam se nic nezapsalo)
 */
async function saveFixedContext(
  target: FixTarget,
  newContext: string,
  model: string,
): Promise<FixPlace[]> {
  const { documentId, places, context: baseContext } = target;
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        const changed: FixPlace[] = [];
        let nextVersion: number | null = null;
        for (const place of places) {
          const { count } = place.translation
            ? await tx.translation.updateMany({
                where: { id: place.translation.id, context: baseContext },
                data: { context: newContext },
              })
            : await tx.document.updateMany({
                where: { id: documentId, context: baseContext },
                data: { context: newContext },
              });
          if (count === 0) {
            changed.push(place);
            continue;
          }

          if (nextVersion === null) {
            const last = await tx.documentVersion.findFirst({
              where: { documentId },
              orderBy: { version: 'desc' },
              select: { version: true },
            });
            nextVersion = (last?.version ?? 0) + 1;
          }
          await tx.documentVersion.create({
            data: {
              documentId,
              version: nextVersion++,
              field: place.translation ? `context:${place.translation.language}` : 'context',
              content: baseContext,
              source: 'ai_regenerate',
              model,
            },
          });
        }
        return changed;
      });
    } catch (e) {
      if (isUniqueViolation(e) && attempt < SAVE_MAX_ATTEMPTS) continue;
      throw e;
    }
  }
}

/**
 * Jazyk, ve kterém je `Document.context`. Kontext dokumentu patří k překladu,
 * který nemá vlastní `Translation.context` (ten vzniká až překladem dokumentu do
 * dalšího jazyka; UI ukazuje `Translation.context || Document.context`). Jazyk
 * jde určit, jen když je takový překlad právě jeden a je v jazyce ze seznamu
 * jazyků překladu – jinak undefined (dokument bez překladu, po regeneraci do
 * jiného jazyka dva kandidáti) a prompt zůstane bez pokynu k jazyku jako dřív.
 */
export function documentContextLanguage(
  translations: readonly { language: string; context: string | null }[] | undefined,
): TranslationLanguage | undefined {
  const owners = (translations ?? []).filter((tr) => !tr.context);
  if (owners.length !== 1) return undefined;
  const language = owners[0]!.language;
  return isTranslationLanguage(language) ? language : undefined;
}

/** Místo, kde je opravovaný kontext uložený. */
interface FixPlace {
  /** null = kontext dokumentu; jinak vlastní kontext tohoto překladu */
  translation: { id: string; language: string } | null;
  /** Označení v poznámkách jobu (`errors`) */
  label: string;
}

/**
 * Jeden opravovaný text kontextu = jedno volání modelu s vlastní rezervací
 * a odečtem. UI ukazuje u překladu `Translation.context || Document.context`,
 * proto se opravuje kontext dokumentu i vlastní kontexty jednotlivých překladů.
 * Tentýž text uložený v dokumentu na víc místech (agentní OCR zakládá
 * `Document.context` i kontext překladu se stejným textem) je jeden cíl: jedno
 * volání, výsledek se zapíše do všech míst.
 */
interface FixTarget {
  documentId: string;
  /** Místa se shodným textem – první určuje `referenceId` a `label` */
  places: FixPlace[];
  /** Kontext na začátku jobu – z něj vychází prompt i podmíněné zápisy */
  context: string;
  transcription: string;
  /** Jazyk kontextu pro pokyn v promptu; undefined = bez pokynu */
  language: TranslationLanguage | undefined;
  /**
   * Deterministické ID odečtu. Cíl s kontextem dokumentu drží původní tvar
   * `fix-context:<jobId>:<docId>` (idempotence jobů rozpracovaných před
   * zavedením kontextů překladů), cíl jen z kontextů překladů přidává jazyk
   * nejstaršího z nich.
   */
  referenceId: string;
  /** Označení cíle v poznámkách jobu (`errors`) – označení prvního místa */
  label: string;
}

interface FixableDocument {
  id: string;
  context: string | null;
  transcription: string;
  translations?: { id: string; language: string; context: string | null }[];
}

/** Kontext, který je co opravovat: neprázdný po ořezu bílých znaků. */
function isFixable(context: string | null | undefined): context is string {
  return (context ?? '').trim() !== '';
}

/**
 * Kontexty k opravě v pořadí stránek: u každého dokumentu nejdřív kontext
 * dokumentu, pak vlastní kontexty překladů od nejstaršího. Prázdné kontexty
 * (i jen z bílých znaků) se vynechají.
 *
 * Místa se v rámci dokumentu slučují podle přesně shodného textu (bez ořezu –
 * podmíněný zápis porovnává přesný text). Routa počítá stejně (`countContextsToFix`:
 * různé texty na dokument).
 *
 * Jazyk výstupu sloučeného cíle: shodný text je tentýž text, tedy v jednom
 * jazyce. Jistý je jazyk překladu, který ho má jako vlastní kontext – bere se
 * nejstarší takový překlad s jazykem ze seznamu. Teprve když v cíli žádný
 * takový překlad není, platí odvozený jazyk kontextu dokumentu
 * (`documentContextLanguage`), případně žádný pokyn.
 */
export function fixTargets(jobId: string, documents: readonly FixableDocument[]): FixTarget[] {
  const targets: FixTarget[] = [];
  for (const doc of documents) {
    const byText = new Map<string, FixTarget>();
    // Cíle, jejichž jazyk už určil překlad (ne odhad z kontextu dokumentu)
    const certain = new Set<FixTarget>();
    const add = (
      context: string,
      place: FixPlace,
      referenceId: string,
      language: TranslationLanguage | undefined,
      certainLanguage: boolean,
    ): void => {
      const existing = byText.get(context);
      if (!existing) {
        const target: FixTarget = {
          documentId: doc.id,
          places: [place],
          context,
          transcription: doc.transcription,
          language,
          referenceId,
          label: place.label,
        };
        byText.set(context, target);
        targets.push(target);
        if (certainLanguage && language) certain.add(target);
        return;
      }
      existing.places.push(place);
      // Jazyk překladu má přednost před odvozeným jazykem kontextu dokumentu
      if (certainLanguage && language && !certain.has(existing)) {
        existing.language = language;
        certain.add(existing);
      }
    };
    if (isFixable(doc.context)) {
      add(
        doc.context,
        { translation: null, label: `Dokument ${doc.id}` },
        `fix-context:${jobId}:${doc.id}`,
        documentContextLanguage(doc.translations),
        false,
      );
    }
    for (const tr of doc.translations ?? []) {
      if (!isFixable(tr.context)) continue;
      add(
        tr.context,
        {
          translation: { id: tr.id, language: tr.language },
          label: `Dokument ${doc.id} (kontext překladu ${tr.language})`,
        },
        `fix-context:${jobId}:${doc.id}:${tr.language}`,
        isTranslationLanguage(tr.language) ? tr.language : undefined,
        true,
      );
    }
  }
  return targets;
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
          document: {
            select: {
              id: true,
              context: true,
              transcription: true,
              // Vlastní kontexty překladů se opravují také; podle překladů se navíc
              // určí jazyk kontextu dokumentu (documentContextLanguage)
              translations: {
                select: { id: true, language: true, context: true },
                orderBy: { createdAt: 'asc' },
              },
            },
          },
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

  const processed = collection.pages.filter((p) => p.document !== null).map((p) => p.document!);

  if (processed.length === 0) {
    throw new Error('Žádné zpracované dokumenty');
  }

  // Prázdný kontext (i jen z mezer) není co opravovat – model se pro něj nevolá,
  // nic se nerezervuje ani neodečítá a do průběhu jobu se nepočítá. Když není
  // co opravovat vůbec, job níže skončí jako hotový (0 z 0).
  const targets = fixTargets(jobId, processed);
  const withoutContext = processed.filter(
    (d) => !targets.some((t) => t.documentId === d.id),
  ).length;
  if (withoutContext > 0) {
    console.log(
      `[Worker:fix-contexts] Job ${jobId}: ${withoutContext} of ${processed.length} documents have no context – skipped without a model call`,
    );
  }

  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      totalPages: targets.length,
      completedPages: 0,
      currentStep: `Opravuji kontext (0/${targets.length})…`,
    },
  });

  // Opakovaný běh téhož jobu (reclaim po pádu workeru): dokumenty, za jejichž
  // opravu job už zaplatil, se znovu nevolají – vyúčtování by kvůli existujícímu
  // referenceId nic neodečetlo a nové volání by platil provozovatel.
  const paid = await chargedReferenceIds(userId, `fix-context:${jobId}:`);

  let completed = 0; // průběh: zpracované kontexty (i chybné a přeskočené)
  let succeeded = 0; // opravené v tomto běhu
  let skipped = 0; // zaplacené už v přerušeném běhu
  let failed = 0;
  // Kredit nestačí (insufficient_credit) nebo ho blokuje jiná akce (credit_busy)
  let creditStop: JobErrorCode | null = null;
  // Odečet kreditu selhal (chyba DB) – další dokumenty se nevolají, jinak by
  // model běžel dál na účet provozovatele (stejně jako OCR dávky).
  let billingFailed = false;
  const errors: string[] = [];

  for (const [targetIndex, target] of targets.entries()) {
    const { referenceId } = target;
    const primary = target.places[0]!;

    if (paid.has(referenceId)) {
      completed++;
      skipped++;
      errors.push(`${target.label}: ${FIX_CONTEXT_SKIPPED_NOTE}`);
      continue;
    }

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        currentStep: `Opravuji kontext (${completed + 1}/${targets.length})…`,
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
          description: primary.translation
            ? `Oprava kontextu překladu (${primary.translation.language}) dokumentu ${target.documentId} [${collection.name}]`
            : `Oprava kontextu dokumentu ${target.documentId} [${collection.name}]`,
          collectionId,
        },
        {
          model: TEXT_MODEL,
          maxTokens: LLM_MAX_TOKENS.fixContext,
          messages: [
            {
              role: 'user',
              content: buildFixDocumentContextPrompt({
                collectionContext: collection.context,
                documentContext: target.context,
                transcription: target.transcription,
                // Oprava zůstane v jazyce opravovaného kontextu
                language: target.language,
              }),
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

      // Místa, kde se kontext během jobu změnil – ruční úprava má přednost
      let changed: FixPlace[] = [];
      if (newContext && newContext !== target.context) {
        changed = await saveFixedContext(target, newContext, response.model);
      }

      completed++;
      // Cíl je opravený, když se zapsal aspoň do jednoho místa (nebo nebylo co
      // měnit); jen samé mezitím změněné kontexty nejsou úspěch ani chyba
      if (changed.length < target.places.length) succeeded++;
      for (const place of changed) {
        console.warn(
          `[Worker:fix-contexts] Context of document ${target.documentId}${
            place.translation ? ` (translation ${place.translation.language})` : ''
          } changed during the job – fix discarded`,
        );
        errors.push(`${place.label}: ${FIX_CONTEXT_CHANGED_NOTE}`);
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
            `z ${targets.length} kontextů` +
            (skipped > 0
              ? `, přeskočeno (zpracované už v přerušeném běhu, oprava se tehdy nemusela uložit): ${skipped}`
              : '') +
            '; nové spuštění opraví všechny kontexty dokumentů svazku znovu',
        );
        break;
      }
      completed++;
      failed++;
      const message = err instanceof Error ? err.message : 'Chyba';
      errors.push(`${target.label}: ${message}`);
    }

    if (billingFailed) {
      errors.push(BILLING_FAILED_MESSAGE);
      break;
    }

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        completedPages: completed,
        currentStep: `Opravuji kontext (${completed}/${targets.length})…`,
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
    if (isShuttingDown() && targetIndex < targets.length - 1) {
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
