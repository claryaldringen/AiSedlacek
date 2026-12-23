/**
 * OCR page processing job handler.
 *
 * Runs as plain async code in a long-lived worker process (no timeout).
 * Called from worker/index.ts when a queued ProcessingJob is found in DB.
 */

import crypto from 'crypto';
import { LANGUAGE_NAMES, requireTranslationLanguage } from '../lib/languages';
import { isCliMode } from '../lib/llm';
import { chargedCreditsOf, createBilledMessage, logUnbilledCharges } from '../lib/billed-message';
import { prisma } from '@ai-sedlacek/db';
import { createVersion } from '@ai-sedlacek/db/versioning';
import {
  consumeCredits,
  getCreditState,
  releaseCreditHold,
  isBlockedByOtherHolds,
  reserveCredits,
  settleCreditHold,
  settledCredits,
  type CreditCharge,
  type CreditShortage,
} from '@ai-sedlacek/db/billing';
import {
  JobError,
  creditBusyError,
  describeCreditShortage,
  isCreditBusy,
  pageErrorMessage,
} from '../lib/job-error';
import {
  OcrRefusalError,
  ocrBatchReservationCredits,
  parseJsonObjectLenient,
  prepareImage,
  processWithClaudeBatch,
  processWithClaudeBatchCli,
} from '@ai-sedlacek/ocr';
import type { OcrAttemptUsage, ProcessingMode } from '@ai-sedlacek/ocr';
import {
  getPreviousPageContext,
  saveDocumentResult,
  regenerateDocumentResult,
  copyDocumentForPage,
  findDedupSourceDocument,
  hashImage,
  loadImage,
} from '../lib/processing-helpers';
import { resetUnfinishedPages, setPageStatus } from '../lib/page-status';
import { errorsKeepingReclaimMarkers } from '../lib/reclaim';
import { createBatches } from '../lib/batch-utils';
import { jobInterruption, type JobInterruption } from '../lib/job-status';
import { isShuttingDown, requeueForShutdown } from '../lib/shutdown';
import { ocrJobDataForResume, type OcrJobResume } from '../lib/job-options';
import {
  LLM_MAX_TOKENS,
  OCR_MODEL,
  TEXT_MODEL,
  buildOcrUserPrompt,
  buildTranslateDocumentPrompt,
  isRefusalBilled,
  isTranslationLanguage,
  ocrUserPrompt,
  type TranslationLanguage,
} from '@ai-sedlacek/shared';

/**
 * Hláška pro stránku, jejíž obrázek nejde načíst z úložiště (chybí soubor apod.).
 * Původní chyba (se serverovou cestou) jde jen do logu, ne k uživateli.
 */
export const IMAGE_UNREADABLE_MESSAGE = 'Obrázek stránky nelze načíst';

/**
 * Hláška pro stránku, jejíž obrázek nejde připravit pro OCR (Sharp: poškozený
 * soubor, nepodporovaný formát, limit pixelů). Hlášku stránky vidí i členové
 * workspace – surová chyba Sharpu jde jen do logu.
 */
export const IMAGE_PREPARE_FAILED_MESSAGE =
  'Obrázek nelze připravit pro OCR – soubor je poškozený, v nepodporovaném formátu nebo příliš velký';

/**
 * Hláška u stránky při nedostatku kreditu – bez částek: chybu stránky vidí
 * i členové sdíleného a veřejného workspace, kterým kredit vlastníka nepatří.
 * Čísla jdou jen do `errors` jobu (vidí ho jen vlastník).
 */
export const INSUFFICIENT_CREDIT_PAGE_MESSAGE = 'Nedostatečný kredit – stránka nebyla zpracována';

/** Hláška kopie, kterou se nepodařilo uložit (odečet se vrátil s transakcí). */
export const COPY_FAILED_MESSAGE = 'Kopii dokumentu se nepodařilo uložit – zkuste zpracování znovu';

/** Hláška stránky, jejíž překlad do dalšího jazyka selhal z jiného než známého důvodu. */
export const TRANSLATION_FAILED_MESSAGE =
  'Překlad do dalšího jazyka se nepodařil – zkuste to znovu';

/**
 * Hláška stránky, kterou nestihl dokončit stream přerušený chybou uprostřed
 * generování (přetížení API, reset spojení). Surová chyba jen do logu.
 */
export const BATCH_INTERRUPTED_MESSAGE =
  'Zpracování přerušila chyba služby Claude – stránka nebyla zpracována, spusťte zpracování znovu';

/**
 * Text do `errors` jobu, když se zpracování zastaví kvůli přerušeným dávkám
 * (výpadek nebo přetížení API) – zbylé stránky se vrátí ke zpracování.
 */
export const JOB_STOPPED_INTERRUPTED_MESSAGE =
  'Zpracování opakovaně přerušila chyba služby Claude – zbylé stránky se vrátily ke zpracování, ' +
  'spusťte ho znovu později';

/**
 * Kolik přerušených dávek po sobě job snese, než zbytek fronty nespustí.
 * Dávka přerušená bez jediné uložené stránky zastaví job hned.
 */
export const MAX_CONSECUTIVE_INTERRUPTED_BATCHES = 2;

/**
 * Hláška stránky, u které model vrátil překlad v nečitelném formátu (JSON nejde
 * naparsovat ani po opravě, nebo v něm chybí překlad). Surová odpověď se jako
 * překlad neukládá.
 */
export const TRANSLATION_UNPARSEABLE_MESSAGE =
  'Model vrátil překlad v nečitelném formátu – překlad se neuložil, zkuste to znovu';

/** Z kolika posledních dokumentů uživatele se odhaduje průměrný výstup na stránku. */
const AVG_OUTPUT_SAMPLE_SIZE = 200;

// Znění promptu je v packages/shared – tady jen dosavadní export.
export { ocrUserPrompt };

/** Hláška stránky, jejíž výsledek se nepodařilo uložit (surová chyba DB jen do logu). */
export const RESULT_SAVE_FAILED_MESSAGE =
  'Výsledek stránky se nepodařilo uložit – zkuste zpracování znovu';

/** Chyba billingu „volný kredit nestačí“ (InsufficientCreditError). */
function insufficientCredit(
  err: unknown,
): { required: number; available: number; balance?: number; reserved?: number } | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as {
    code?: unknown;
    required?: unknown;
    available?: unknown;
    balance?: unknown;
    reserved?: unknown;
  };
  return e.code === 'insufficient_credit' &&
    typeof e.required === 'number' &&
    typeof e.available === 'number'
    ? {
        required: e.required,
        available: e.available,
        balance: typeof e.balance === 'number' ? e.balance : undefined,
        reserved: typeof e.reserved === 'number' ? e.reserved : undefined,
      }
    : null;
}

/** Volný kredit nestačí na rezervaci další dávky nebo kopie (BIL-1) – text do `errors` jobu. */
export function insufficientCreditMessage(required: number, available: number): string {
  return describeCreditShortage({ required, available }).message;
}

interface PreparedPage {
  pageId: string;
  // Jen odkaz na obrázek – samotná data se načtou až pro konkrétní dávku (PERF-1)
  imageUrl: string;
  imageHash: string;
  fileSize: number;
  collectionId: string | null;
  collectionContext: string | null;
  existingDocId: string | null;
}

export interface ProcessPagesJobData {
  jobId: string;
  userId: string;
  pageIds: string[];
  collectionId?: string;
  language: string;
  mode: ProcessingMode;
  /**
   * Regenerace (DAT-1, `jobData = {"regenerate": true}`): stránky s existujícím
   * dokumentem se nepřeskakují ani nededuplikují, projdou OCR a výsledek se zapíše
   * do EXISTUJÍCÍHO dokumentu (předchozí hodnoty jako verze `ai_regenerate`).
   */
  regenerate?: boolean;
  /** Navázání po řízeném ukončení workeru – viz `OcrJobResume`. */
  resume?: OcrJobResume;
}

export async function processPages(data: ProcessPagesJobData): Promise<void> {
  const {
    jobId,
    userId,
    pageIds: rawPageIds,
    collectionId,
    mode,
    regenerate = false,
    resume,
  } = data;
  // Jazyk jde do promptů (OCR i překlad existujících dokumentů) – ověřit hned,
  // než se sáhne na stránky, cokoli rezervuje nebo zavolá model. Routa jiný
  // jazyk než ze seznamu nepřijme; tohle chrání před staršími a ručně
  // založenými joby (job skončí chybou, stránky se vrátí do výchozího stavu).
  const language = requireTranslationLanguage(data.language, 'Cílový jazyk zpracování');

  // Load collection name for transaction descriptions
  let collectionName: string | null = null;
  if (collectionId) {
    const col = await prisma.collection.findUnique({
      where: { id: collectionId },
      select: { name: true },
    });
    collectionName = col?.name ?? null;
  }
  const collectionLabel = collectionName ? ` [${collectionName}]` : '';

  // Navázání po řízeném ukončení: jen stránky, které předchozí běh neposlal do
  // modelu. Stránka, která tehdy selhala až po zaplaceném volání (odmítnutí,
  // useknutý výstup), se znovu neposílá – stálo by to druhé volání.
  const resumeSet = resume ? new Set(resume.pageIds) : null;
  const activePageIds = resumeSet ? rawPageIds.filter((id) => resumeSet.has(id)) : rawPageIds;
  const resumedDone = rawPageIds.length - activePageIds.length;
  const errors: string[] = resume ? [...resume.errors] : [];

  // ── Sort pages by order ──────────────────────────────
  const pages = await prisma.page.findMany({
    where: { id: { in: activePageIds } },
    select: { id: true, order: true },
    orderBy: { order: 'asc' },
  });
  const ordered = pages.filter((p) => p.order !== null).map((p) => p.id);
  const orderedSet = new Set(ordered);
  const unordered = activePageIds.filter((id) => !orderedSet.has(id));
  const pageIds = [...ordered, ...unordered];

  const total = rawPageIds.length;
  let completed = resumedDone;

  // ── Prepare pages (skip blank, already-translated, dedup, load images) ──
  // Odhad výstupu na stránku z posledních dokumentů uživatele (dřív průměr přes
  // dokumenty všech uživatelů – průchod celou tabulkou při každém jobu).
  const recentDocs = await prisma.document.findMany({
    where: { page: { userId }, outputTokens: { not: null } },
    orderBy: { createdAt: 'desc' },
    take: AVG_OUTPUT_SAMPLE_SIZE,
    select: { outputTokens: true },
  });
  const avgOutputPerPage =
    recentDocs.length > 0
      ? Math.round(
          recentDocs.reduce((sum, d) => sum + (d.outputTokens ?? 0), 0) / recentDocs.length,
        )
      : 1500;

  const pagesToProcess: PreparedPage[] = [];
  const skippedCount = {
    blank: 0,
    alreadyTranslated: 0,
    alreadyRegenerated: 0,
    deduped: 0,
    notFound: 0,
    imageUnreadable: 0,
    insufficientCredit: 0,
    copyFailed: 0,
  };
  // Nedostatek kreditu u některé stránky → kód chyby jobu pro lokalizovanou hlášku v UI
  let creditShort = resume?.creditShort ?? false;

  /**
   * Job se má zastavit už v přípravě (zrušení uživatelem, řízené ukončení
   * workeru): stránky, které nestihl, se vrátí do výchozího stavu; při ukončení
   * workeru se job vrátí do fronty a po restartu naváže (hotové stránky přeskočí).
   */
  const stopPreparation = async (reason: JobInterruption): Promise<void> => {
    console.log(`[Worker] Job ${jobId} stopped during preparation (${reason})`);
    await resetUnfinishedPages(pageIds.filter((id) => typeof id === 'string'));
    if (reason === 'shutdown') await requeueForShutdown(jobId);
  };

  for (let i = 0; i < pageIds.length; i++) {
    const pageId = pageIds[i]!;

    if (isShuttingDown()) {
      await stopPreparation('shutdown');
      return;
    }

    // Update progress during preparation
    if (i % 3 === 0 || i === pageIds.length - 1) {
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          currentStep: `Příprava stránek ${i + 1}/${pageIds.length}…`,
        },
      });
    }

    if (typeof pageId !== 'string') {
      skippedCount.notFound++;
      continue;
    }

    // Jen pole potřebná k rozhodnutí – texty dokumentu (a hlavně `rawResponse`
    // s výstupem celé dávky) se pro každou stránku nenačítají; zdroj překladu se
    // dotáhne až ve větvi, která překládá.
    const page = await prisma.page.findUnique({
      where: { id: pageId },
      select: {
        status: true,
        imageUrl: true,
        collection: { select: { id: true, context: true } },
        document: {
          select: {
            id: true,
            batchId: true,
            translations: { select: { language: true } },
          },
        },
      },
    });

    if (!page) {
      errors.push(`Stránka ${pageId} nenalezena`);
      skippedCount.notFound++;
      continue;
    }

    // Skip blank pages
    if (page.status === 'blank') {
      skippedCount.blank++;
      continue;
    }

    // Archivovanou („smazanou") stránku nezpracovávat – zápis done/error by ji
    // odarchivoval a ve veřejném svazku znovu zveřejnil.
    if (page.status === 'archived') {
      skippedCount.notFound++;
      continue;
    }

    // Regenerace: stránku, kterou tento job už přegeneroval (batchId = jobId),
    // po restartu workeru znovu neposílat – zbytečně by se platilo podruhé.
    if (regenerate && page.document !== null && page.document.batchId === jobId) {
      await setPageStatus(pageId, 'done');
      skippedCount.alreadyRegenerated++;
      continue;
    }

    // Skip pages with existing translation in the target language
    // (při regeneraci se stránky s dokumentem naopak zpracují znovu)
    if (page.document !== null && !regenerate) {
      const hasTranslation = page.document.translations.some(
        (t: { language: string }) => t.language === language,
      );
      if (hasTranslation) {
        // Web při spuštění jobu přepne stránky na 'processing' – přeskočenou
        // stránku je nutné vrátit, jinak v UI visí jako zpracovávaná.
        await setPageStatus(pageId, 'done');
        skippedCount.alreadyTranslated++;
        continue;
      }

      // Document exists but no translation in target language → translate existing content
      const source =
        page.document.translations.length > 0
          ? await loadTranslationSource(page.document.id)
          : null;
      const sourceTranslation = source ? pickTranslationSource(source.translations) : undefined;
      if (source && sourceTranslation) {
        // Placený krok – zrušený job ani ukončovaný worker ho už nespouští
        const stop = await jobInterruption(jobId);
        if (stop) {
          await stopPreparation(stop);
          return;
        }

        await setPageStatus(pageId, 'processing');

        try {
          await translateExistingDocument(
            jobId,
            userId,
            source,
            sourceTranslation,
            language,
            collectionLabel,
            page.collection?.id ?? collectionId ?? null,
          );
          await setPageStatus(pageId, 'done');
        } catch (err) {
          // Kredit blokuje jiná běžící akce uživatele – celý job končí credit_busy
          // (job-failure.ts), nedokončené stránky se vrátí do výchozího stavu.
          if (isCreditBusy(err)) throw err;
          const shortage = insufficientCredit(err);
          if (shortage) {
            creditShort = true;
            errors.push(`Stránka ${pageId}: ${describeCreditShortage(shortage).message}`);
            await setPageStatus(pageId, 'done', INSUFFICIENT_CREDIT_PAGE_MESSAGE);
          } else {
            // Surová chyba (SDK, DB) jen do logu; stránka i job dostanou čitelný text
            console.error(
              `[Worker] Translation of page ${pageId} failed:`,
              err instanceof Error ? err.message : err,
            );
            const msg = pageErrorMessage(err, TRANSLATION_FAILED_MESSAGE);
            errors.push(`Stránka ${pageId}: ${msg}`);
            await setPageStatus(pageId, 'done', msg);
          }
        }

        completed++;
        await prisma.processingJob.update({
          where: { id: jobId },
          data: { completedPages: completed },
        });
        continue;
      }
    }

    // Set page to processing
    await setPageStatus(pageId, 'processing');

    // Hash obrázku (buffer se hned zahodí, viz hashImage). Chybějící nebo
    // nečitelný soubor skončí chybou jen u této stránky, ne celého jobu.
    let imageHash: string;
    let fileSize: number;
    try {
      ({ imageHash, fileSize } = await hashImage(page.imageUrl));
    } catch (err) {
      console.error(
        `[Worker] Image of page ${pageId} cannot be read:`,
        err instanceof Error ? err.message : err,
      );
      errors.push(`Stránka ${pageId}: ${IMAGE_UNREADABLE_MESSAGE}`);
      await markPageFailed(pageId, page.document?.id ?? null, IMAGE_UNREADABLE_MESSAGE);
      skippedCount.imageUnreadable++;
      continue;
    }

    // Dedup: existující dokument se stejným hashem – jen v rámci téhož uživatele
    // a jen z výstupu API (SEC-2, viz findDedupSourceDocument). Regenerace se
    // nikdy nededuplikuje – uživatel chce nový výstup modelu.
    const existingByHash =
      !regenerate && page.document === null
        ? await findDedupSourceDocument(userId, imageHash)
        : null;

    if (existingByHash !== null) {
      // Placený krok (kopie a případný překlad) – zrušený job ani ukončovaný
      // worker ho už nespouští
      const stop = await jobInterruption(jobId);
      if (stop) {
        await stopPreparation(stop);
        return;
      }

      // Dedup: kopie existujícího dokumentu místo nového OCR. Účtuje se cena
      // původního zpracování podle jeho modelu, jen z volného kreditu (BIL-1)
      // a v téže transakci jako zápis kopie – když kopie selže, odečet se vrátí
      // a selže jen tato stránka (opakování neúčtuje díky deterministickému klíči).
      let copiedDoc: { id: string };
      try {
        const copied = await consumeCredits(
          userId,
          {
            referenceId: dedupReferenceId(pageId, existingByHash.id),
            description: `OCR stránky ${pageId} (deduplikace)${collectionLabel}`,
            model: existingByHash.model ?? OCR_MODEL,
            inputTokens: existingByHash.inputTokens ?? 0,
            outputTokens: existingByHash.outputTokens ?? 0,
            collectionId: page.collection?.id ?? collectionId ?? null,
          },
          (tx, charged) => copyDocumentForPage(tx, pageId, existingByHash, settledCredits(charged)),
        );
        if (!copied.ok) {
          // Kredit blokuje jiná běžící akce → job končí credit_busy (stránky zpět)
          if (isBlockedByOtherHolds(copied)) throw creditBusyError(copied);
          creditShort = true;
          errors.push(`Stránka ${pageId}: ${describeCreditShortage(copied).message}`);
          await setPageStatus(pageId, 'pending', INSUFFICIENT_CREDIT_PAGE_MESSAGE);
          skippedCount.insufficientCredit++;
          continue;
        }
        copiedDoc = copied.value!;
      } catch (err) {
        if (isCreditBusy(err)) throw err;
        console.error(
          `[Worker] Dedup copy for page ${pageId} failed:`,
          err instanceof Error ? err.message : err,
        );
        errors.push(`Stránka ${pageId}: ${COPY_FAILED_MESSAGE}`);
        await markPageFailed(pageId, null, COPY_FAILED_MESSAGE);
        skippedCount.copyFailed++;
        continue;
      }

      // Check if copied document has translation in target language
      const hasTargetTranslation = existingByHash.translations.some(
        (t: { language: string }) => t.language === language,
      );

      // Kopie je uložená (stránka bude `done`); nepovedený překlad do cílového
      // jazyka se poznamená u stránky i v jobu.
      let translationError: string | null = null;
      if (!hasTargetTranslation) {
        const sourceTranslation = pickTranslationSource(existingByHash.translations);
        if (sourceTranslation) {
          try {
            await translateExistingDocument(
              jobId,
              userId,
              {
                id: copiedDoc.id,
                context: existingByHash.context,
                glossary: existingByHash.glossary,
              },
              sourceTranslation,
              language,
              collectionLabel,
              page.collection?.id ?? collectionId ?? null,
            );
          } catch (err) {
            if (isCreditBusy(err)) throw err;
            const shortage = insufficientCredit(err);
            if (shortage) {
              creditShort = true;
              errors.push(`Stránka ${pageId}: ${describeCreditShortage(shortage).message}`);
              translationError = INSUFFICIENT_CREDIT_PAGE_MESSAGE;
            } else {
              console.error(
                `[Worker] Translation of copied page ${pageId} failed:`,
                err instanceof Error ? err.message : err,
              );
              translationError = pageErrorMessage(err, TRANSLATION_FAILED_MESSAGE);
              errors.push(`Stránka ${pageId}: ${translationError}`);
            }
          }
        }
      }

      await setPageStatus(pageId, 'done', translationError);

      skippedCount.deduped++;
      completed++;
      await prisma.processingJob.update({
        where: { id: jobId },
        data: { completedPages: completed },
      });
      continue;
    }

    pagesToProcess.push({
      pageId,
      imageUrl: page.imageUrl,
      imageHash,
      fileSize,
      collectionId: page.collection?.id ?? collectionId ?? null,
      collectionContext: page.collection?.context ?? null,
      existingDocId: page.document?.id ?? null,
    });
  }

  // Zrušení během posledního placeného kroku přípravy: nepokračovat a hlavně
  // nepřepsat `cancelled` závěrečným zápisem. (Ukončení workeru řeší smyčka
  // dávek; job bez dávek se prostě dokončí.)
  const afterPreparation = await jobInterruption(jobId);
  if (afterPreparation === 'cancelled' || afterPreparation === 'error') {
    await stopPreparation(afterPreparation);
    return;
  }

  // Update job progress for skipped pages
  const totalSkipped =
    skippedCount.blank +
    skippedCount.alreadyTranslated +
    skippedCount.alreadyRegenerated +
    skippedCount.deduped +
    skippedCount.notFound +
    skippedCount.imageUnreadable +
    skippedCount.insufficientCredit +
    skippedCount.copyFailed;

  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      completedPages: totalSkipped + resumedDone,
      currentStep: `Připraveno ${pagesToProcess.length} stránek ke zpracování (${totalSkipped} přeskočeno)`,
    },
  });

  completed = totalSkipped + resumedDone;

  // If nothing to process, finish early
  if (pagesToProcess.length === 0) {
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        status: errors.length > 0 && errors.length >= total ? 'error' : 'completed',
        currentStep: 'Hotovo',
        completedPages: total,
        errors: await errorsKeepingReclaimMarkers(jobId, errors),
        ...(creditShort ? { errorCode: 'insufficient_credit' } : {}),
      },
    });
    return;
  }

  // ── Create batches ───────────────────────────────────
  const batchPages = pagesToProcess.map((p) => ({
    ...p,
    id: p.pageId,
  }));

  const batches = createBatches(batchPages, {
    inputTokenBudget: 180_000,
    maxOutputTokens: 16_000,
    avgOutputPerPage: Math.max(avgOutputPerPage, 2500),
  });

  // ── Process each batch ───────────────────────────────
  // Fronta dávek: dávka, na jejíž rezervaci nestačí volný kredit, se zmenší
  // a zbytek jejích stránek se vrátí na začátek fronty (BIL-1).
  const queue = [...batches];
  let batchNo = 0;
  // Přerušené dávky po sobě (výpadek API) – viz MAX_CONSECUTIVE_INTERRUPTED_BATCHES
  let consecutiveInterrupted = 0;

  /**
   * Volný kredit nestačí na další dávku: job se zastaví s chybou a nezpracované
   * stránky se vrátí do výchozího stavu. Když kredit blokují jen rezervace jiných
   * běžících akcí uživatele (bez nich by zůstatek stačil), je to `credit_busy` –
   * spustit znovu po jejich dokončení; jinak `insufficient_credit` – dobít.
   */
  const stopForCredit = async (
    pending: { pageId: string }[],
    shortage: CreditShortage,
  ): Promise<void> => {
    const { code, message } = describeCreditShortage(shortage);
    await resetUnfinishedPages(pending.map((p) => p.pageId));
    errors.push(message);
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        status: 'error',
        completedPages: completed,
        errors: await errorsKeepingReclaimMarkers(jobId, errors),
        currentStep:
          code === 'credit_busy' ? 'Kredit rezervovaný jiným zpracováním' : 'Nedostatečný kredit',
        errorCode: code,
      },
    });
  };

  while (queue.length > 0) {
    // Řízené ukončení workeru (deploy, restart): rozpracovaná dávka výše doběhla
    // včetně vyúčtování a uložení; zbylé stránky se vrátí a job jde zpět do
    // fronty bez značky reclaimu – po restartu naváže, hotové stránky přeskočí.
    if (isShuttingDown()) {
      const remaining = queue.flat().map((p) => p.pageId);
      await resetUnfinishedPages(remaining);
      await requeueForShutdown(
        jobId,
        ocrJobDataForResume(regenerate, { pageIds: remaining, errors, creditShort }),
      );
      return;
    }

    let batch = queue.shift()!;
    batchNo++;

    // Get previous context from the first page's collection
    const firstPage = batch[0]!;
    const previousContext = await getPreviousPageContext(
      firstPage.collectionId,
      firstPage.pageId,
      language,
    );

    // Build user prompt — localized so Claude responds in the target language
    // (česky jen pro češtinu; cílový jazyk je v promptu výslovně, viz ocrUserPrompt).
    // V režimu `translate` žádá překlad, ne přepis.
    const userPrompt = buildOcrUserPrompt(language, firstPage.collectionContext, mode);
    const promptText = `${previousContext ?? ''}\n${userPrompt}`;
    const holdFor = (pageCount: number): number =>
      ocrBatchReservationCredits(pageCount, promptText, mode);

    // Dávka jen tak velká, na kolik stránek stačí volný kredit – rezervuje se
    // maximální cena (celý max_tokens), takže při nízkém zůstatku menší dávky.
    const credit = await getCreditState(userId);
    const affordable = affordablePageCount(batch.length, credit.available, holdFor);
    if (affordable === 0) {
      await stopForCredit([...batch, ...queue.flat()], { required: holdFor(1), ...credit });
      return;
    }
    if (affordable < batch.length) {
      queue.unshift(batch.slice(affordable));
      batch = batch.slice(0, affordable);
    }
    const totalBatches = batchNo + queue.length;

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        currentStep: `Zpracovávám dávku ${batchNo}/${totalBatches} (${batch.length} stránek)…`,
      },
    });

    // Obrázky dávky se načítají a připravují až teď, postupně a jen pro tuto dávku;
    // po skončení iterace je uvolní GC (PERF-1). Stránka, jejíž obrázek nejde načíst
    // nebo připravit, skončí chybou sama – nesmí shodit celou dávku ani zbytek jobu.
    const images: { buffer: Buffer; pageId: string; index: number }[] = [];
    const sentPages: (typeof batch)[number][] = [];
    for (const p of batch) {
      let original: Buffer;
      try {
        original = await loadImage(p.imageUrl);
      } catch (err) {
        // Chyba čtení nese serverovou cestu – do logu, uživateli obecná hláška
        console.error(
          `[Worker] Image of page ${p.pageId} cannot be read:`,
          err instanceof Error ? err.message : err,
        );
        errors.push(`Stránka ${p.pageId}: ${IMAGE_UNREADABLE_MESSAGE}`);
        await markPageFailed(p.pageId, p.existingDocId, IMAGE_UNREADABLE_MESSAGE);
        continue;
      }
      try {
        const { buffer } = await prepareImage(original);
        images.push({ buffer, pageId: p.pageId, index: sentPages.length });
        sentPages.push(p);
      } catch (err) {
        // Surová chyba Sharpu jen do logu, stránka i job dostanou pevný text
        console.error(
          `[Worker] Image preparation failed for page ${p.pageId}:`,
          err instanceof Error ? err.message : err,
        );
        errors.push(`Stránka ${p.pageId}: ${IMAGE_PREPARE_FAILED_MESSAGE}`);
        await markPageFailed(p.pageId, p.existingDocId, IMAGE_PREPARE_FAILED_MESSAGE);
      }
    }

    if (sentPages.length === 0) {
      completed += batch.length;
      await prisma.processingJob.update({
        where: { id: jobId },
        data: { completedPages: completed },
      });
      continue;
    }

    // Klíč odečtu je deterministický a odvozený od jobu a stránek dávky (BIL-3):
    // dřívější `batch-${jobId}-${batchIdx}` po reclaimu kolidoval – dávky se číslují
    // znovu od 0, nová dávka 0 (jiné stránky) tak „idempotentně" prošla bez
    // zaplacení. Opakované zpracování stejných stránek po restartu se naopak
    // neúčtuje dvakrát.
    const batchDescription = `OCR dávka ${batchNo} (${sentPages.length} stránek)${collectionLabel}`;
    const batchReferenceId = ocrBatchReferenceId(
      jobId,
      sentPages.map((p) => p.pageId),
    );

    // Rezervace maximální ceny dávky těsně před voláním API (BIL-1). Mezi odhadem
    // výše a rezervací mohl volný kredit spotřebovat souběžný job – pak stop.
    const reservation = await reserveCredits({
      userId,
      jobId,
      referenceId: batchReferenceId,
      description: batchDescription,
      amount: holdFor(sentPages.length),
    });
    if (!reservation.ok) {
      await stopForCredit([...sentPages, ...queue.flat()], reservation);
      return;
    }
    const hold = reservation.hold;

    // Call Claude with all images in the batch at once
    const estimatedTotal = avgOutputPerPage * sentPages.length;
    let lastProgressUpdate = 0;

    const processBatch = isCliMode() ? processWithClaudeBatchCli : processWithClaudeBatch;
    let batchResult: Awaited<ReturnType<typeof processWithClaudeBatch>>;
    try {
      batchResult = await processBatch(images, userPrompt, {
        previousContext,
        estimatedOutputTokens: estimatedTotal,
        mode,
        language,
        onProgress: (currentTokens, estimated) => {
          const now = Date.now();
          if (now - lastProgressUpdate < 2000) return;
          lastProgressUpdate = now;

          const pct = Math.min(99, Math.round((currentTokens / estimated) * 100));
          void prisma.processingJob
            .update({
              where: { id: jobId },
              data: {
                currentStep: `Dávka ${batchNo}/${totalBatches} — ${currentTokens.toLocaleString('cs')} / ~${estimated.toLocaleString('cs')} tokenů (${pct}%)`,
              },
            })
            .catch(() => {});
        },
      });
    } catch (err) {
      // Odmítnutí bezpečnostním filtrem (i po fallbacku) se týká jen této dávky –
      // stránky dostanou chybu, job pokračuje dalšími dávkami.
      if (!(err instanceof OcrRefusalError)) {
        // Volání selhalo dřív, než vznikla spotřeba (chyba sítě nebo API před prvním
        // eventem streamu) – rezervaci uvolnit. Přerušení uprostřed generování
        // processWithClaudeBatch nevyhazuje, vrací ho jako výsledek s `interrupted`.
        await releaseCreditHold(hold).catch((releaseErr: unknown) => {
          console.error(`[Worker] Release of hold ${hold.id} failed:`, releaseErr);
        });
        throw err;
      }
      console.warn(
        `[Worker] Batch ${batchNo} refused (${err.category ?? 'unknown'}):`,
        err.message,
      );
      // Vlastní klíč odmítnutí: po reclaimu může tatáž sada stránek projít –
      // se sdíleným klíčem by se úspěšné OCR „zaplatilo" cenou odmítnutí.
      const refusedReferenceId = ocrBatchRefusedReferenceId(
        jobId,
        sentPages.map((p) => p.pageId),
      );
      const refusedDescription = `OCR dávka ${batchNo} – odmítnuto modelem${collectionLabel}`;
      const refusedCharges = withCollection(firstPage.collectionId, [
        ...refusalCharges(err.usage, refusedReferenceId, refusedDescription),
        ...declinedAttemptCharges(err.declinedAttempts, refusedDescription, refusedReferenceId),
      ]);
      await settleCreditHold(hold, refusedCharges).catch(async (billingErr: unknown) => {
        console.error(`[Worker] Billing of refused batch failed for job ${jobId}:`, billingErr);
        logUnbilledCharges({ userId, jobId }, refusedCharges, billingErr);
        await releaseCreditHold(hold).catch(() => false);
      });
      for (const p of sentPages) {
        errors.push(`Stránka ${p.pageId}: ${err.message}`);
        await markPageFailed(p.pageId, p.existingDocId, err.message);
      }
      completed += batch.length;
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          completedPages: completed,
          errors: await errorsKeepingReclaimMarkers(jobId, errors),
        },
      });
      continue;
    }
    const {
      results,
      rawResponse,
      processingTimeMs,
      model,
      inputTokens,
      outputTokens,
      truncated,
      interrupted,
      parseProblem,
      declinedAttempts,
    } = batchResult;

    // Stream přerušený uprostřed generování (overloaded_error v SSE, reset
    // spojení) se zpracuje jako useknutý výstup: kompletní stránky se uloží,
    // zbytek dávky skončí chybou a job pokračuje – jen když dávka něco uložila
    // a nejde o opakované přerušení (viz níže). Spotřeba ze snapshotu se účtuje
    // s vlastním klíčem – po reclaimu úspěšné OCR téže sady stránek nesmí
    // narazit na klíč přerušeného volání.
    const chargeReferenceId = interrupted
      ? ocrBatchInterruptedReferenceId(
          jobId,
          sentPages.map((p) => p.pageId),
        )
      : batchReferenceId;
    const chargeDescription = interrupted
      ? `OCR dávka ${batchNo} – přerušeno${collectionLabel}`
      : batchDescription;
    if (interrupted) {
      console.warn(
        `[Worker] Batch ${batchNo} interrupted mid-stream: ${results.length}/${sentPages.length} ` +
          `complete pages (${model}, ${inputTokens}+${outputTokens} tokens)`,
      );
    }

    // Vyúčtování hned po získání usage, ještě před ukládáním – pád workeru mezi
    // uložením a odečtem by jinak nechal zpracování nezaplacené. Pokusy, které
    // serverový fallback odmítl, top-level usage nepokrývá – účtují se zvlášť
    // (každý svým modelem a s klíčem odvozeným od klíče dávky) v téže rezervaci.
    // Chyba billingu (DB) nesmí zahodit výstup dávky, který už je zaplacený
    // Anthropicu: výsledky se uloží a další dávky se zastaví.
    let billingFailed = false;
    // Skutečný odečet za dávku (i s odmítnutými pokusy) se rozpočítá na stránky
    // a uloží k dokumentům (BIL-11); při selhání vyúčtování zůstane neznámý.
    let perPageCharged: number | null = null;
    const batchCharges = withCollection(firstPage.collectionId, [
      {
        referenceId: chargeReferenceId,
        description: chargeDescription,
        model,
        inputTokens,
        outputTokens,
      },
      ...declinedAttemptCharges(declinedAttempts, chargeDescription, chargeReferenceId),
    ]);
    try {
      const settle = await settleCreditHold(hold, batchCharges);
      perPageCharged = Math.round(settledCredits(settle) / sentPages.length);
    } catch (err) {
      console.error(`[Worker] Billing failed for job ${jobId}, batch ${batchNo}:`, err);
      logUnbilledCharges({ userId, jobId }, batchCharges, err);
      billingFailed = true;
      await releaseCreditHold(hold).catch(() => false);
    }

    // Distribute tokens proportionally across pages in the batch
    const perPageInputTokens = Math.round(inputTokens / sentPages.length);
    const perPageOutputTokens = Math.round(outputTokens / sentPages.length);
    const perPageProcessingTimeMs = Math.round(processingTimeMs / sentPages.length);

    // Save results for each page
    const savedDocs: { pageId: string; docId: string }[] = [];
    for (const { index, result } of results) {
      const pageInfo = sentPages[index];
      if (!pageInfo) continue;

      try {
        const metadata = {
          model,
          inputTokens: perPageInputTokens,
          outputTokens: perPageOutputTokens,
          processingTimeMs: perPageProcessingTimeMs,
          chargedCredits: perPageCharged,
        };
        const doc =
          regenerate && pageInfo.existingDocId
            ? await regenerateDocumentResult(
                pageInfo.existingDocId,
                result,
                rawResponse,
                metadata,
                language,
                jobId,
              )
            : await saveDocumentResult(
                pageInfo.pageId,
                pageInfo.existingDocId ? { id: pageInfo.existingDocId } : null,
                pageInfo.imageHash,
                result,
                rawResponse,
                metadata,
                language,
              );

        savedDocs.push({ pageId: pageInfo.pageId, docId: doc.id });

        await setPageStatus(pageInfo.pageId, 'done');
      } catch (err) {
        // Surová chyba DB jen do logu – hlášku stránky vidí i členové workspace
        console.error(
          `[Worker] Save failed for page ${pageInfo.pageId}:`,
          err instanceof Error ? err.message : err,
        );
        errors.push(`Stránka ${pageInfo.pageId}: ${RESULT_SAVE_FAILED_MESSAGE}`);
        await markPageFailed(pageInfo.pageId, pageInfo.existingDocId, RESULT_SAVE_FAILED_MESSAGE);
      }
    }

    // Handle pages that didn't get a result. Při useknutí výstupu (stop_reason
    // max_tokens) nebo přerušení streamu se kompletní stránky uloží výše a zbytek
    // skončí jasnou chybou – neúplný výsledek se nikdy neukládá (LLM-2). Účtuje se
    // skutečná spotřeba volání.
    const processedIndices = new Set(results.map((r) => r.index));
    for (let idx = 0; idx < sentPages.length; idx++) {
      if (!processedIndices.has(idx)) {
        const pageInfo = sentPages[idx]!;
        // parseProblem: výstup nešel jednoznačně přiřadit ke stránkám, takže se
        // raději neuložilo nic, než aby se přepis uložil k jiné stránce (LLM-3).
        // U přerušeného streamu je příčinou přerušení (neúplné číslování z něj plyne).
        const message = interrupted
          ? BATCH_INTERRUPTED_MESSAGE
          : (parseProblem ??
            (truncated
              ? 'Výstup modelu byl useknut (limit max_tokens) – stránka nebyla zpracována, spusťte zpracování znovu'
              : 'Model nevrátil výsledek pro tuto stránku'));
        errors.push(`Stránka ${pageInfo.pageId}: ${message}`);
        await markPageFailed(pageInfo.pageId, pageInfo.existingDocId, message);
      }
    }

    // Update completed count
    completed += batch.length;

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        completedPages: completed,
        currentStep: `Dávka ${batchNo}/${totalBatches} hotova`,
      },
    });

    console.log(
      `[Worker] Batch ${batchNo}/${totalBatches} done: ${sentPages.length} pages in ${processingTimeMs}ms (${model}, ${inputTokens}+${outputTokens} tokens)`,
    );

    // Vyúčtování selhalo – další dávky nespouštět
    if (billingFailed) {
      await resetUnfinishedPages(queue.flat().map((p) => p.pageId));
      errors.push('Odečet kreditu selhal – výsledky dávky uloženy, zpracování zastaveno');
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          status: 'error',
          completedPages: completed,
          errors: await errorsKeepingReclaimMarkers(jobId, errors),
          currentStep: 'Odečet kreditu selhal',
        },
      });
      return;
    }

    // Přerušená dávka bez jediné uložené stránky nebo opakované přerušení =
    // výpadek API: další dávky by platily vstup (obrázky) znovu za nic. Zbytek
    // fronty se vrátí ke zpracování a job skončí chybou API. (Po poslední dávce
    // není co zastavovat – job doběhne běžně.)
    consecutiveInterrupted = interrupted ? consecutiveInterrupted + 1 : 0;
    if (
      interrupted &&
      queue.length > 0 &&
      (savedDocs.length === 0 || consecutiveInterrupted >= MAX_CONSECUTIVE_INTERRUPTED_BATCHES)
    ) {
      const pending = queue.flat().map((p) => p.pageId);
      console.warn(
        `[Worker] Job ${jobId} stopped after interrupted batch ${batchNo} ` +
          `(${savedDocs.length} saved, ${consecutiveInterrupted} in a row) – ${pending.length} pages reset`,
      );
      await resetUnfinishedPages(pending);
      errors.push(JOB_STOPPED_INTERRUPTED_MESSAGE);
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          status: 'error',
          completedPages: completed,
          errors: await errorsKeepingReclaimMarkers(jobId, errors),
          currentStep: 'Zpracování přerušila chyba služby Claude',
          errorCode: 'api_error',
        },
      });
      return;
    }

    // Check if job was cancelled between batches
    const jobRecord = await prisma.processingJob.findUnique({
      where: { id: jobId },
      select: { status: true },
    });
    const jobStatus = jobRecord?.status ?? 'running';

    if (jobStatus === 'cancelled') {
      await resetUnfinishedPages(queue.flat().map((p) => p.pageId));
      return;
    }

    if (jobStatus === 'error') {
      return;
    }
  }

  // ── Complete job ─────────────────────────────────────
  // Surface collected per-page errors, and flag the job as failed when nothing
  // succeeded (previously it always reported 'completed', hiding total failures).
  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      status: errors.length > 0 && errors.length >= total ? 'error' : 'completed',
      currentStep: 'Hotovo',
      completedPages: total,
      errors: await errorsKeepingReclaimMarkers(jobId, errors),
      ...(creditShort ? { errorCode: 'insufficient_credit' } : {}),
    },
  });
}

/**
 * Označí neúspěšné zpracování stránky. Stránka s existujícím dokumentem (typicky
 * nepovedená regenerace) zůstává `done` – její dokument je nedotčený – a chyba se
 * jen poznamená do `errorMessage`; stránka bez dokumentu přejde do `error`.
 */
async function markPageFailed(
  pageId: string,
  existingDocId: string | null,
  message: string,
): Promise<void> {
  await setPageStatus(pageId, existingDocId ? 'done' : 'error', message);
}

/**
 * Deterministický `referenceId` odečtu za OCR dávku: job + hash seřazených ID
 * stránek, které šly do API. Každá stránka je v jednom běhu jobu jen v jedné
 * dávce, takže různé dávky nekolidují; po restartu dostane stejná sada stránek
 * stejný klíč (idempotentní odečet) a jiná sada jiný.
 */
export function ocrBatchReferenceId(jobId: string, pageIds: string[]): string {
  return `ocr-batch:${jobId}:${pageSetDigest(pageIds)}`;
}

/**
 * `referenceId` odečtu za dávku odmítnutou bezpečnostním filtrem. Liší se od
 * `ocrBatchReferenceId`, aby po reclaimu úspěšné OCR téže sady stránek nenarazilo
 * na idempotentní klíč odmítnutí a neprošlo za cenu odmítnutého volání.
 */
export function ocrBatchRefusedReferenceId(jobId: string, pageIds: string[]): string {
  return `ocr-batch-refused:${jobId}:${pageSetDigest(pageIds)}`;
}

/**
 * `referenceId` odečtu za dávku, jejíž stream spadl uprostřed generování (uložené
 * jsou jen kompletní stránky). Liší se od `ocrBatchReferenceId` i od klíče
 * odmítnutí – po reclaimu úspěšné OCR téže sady stránek nesmí projít
 * „idempotentně" za cenu přerušeného volání.
 */
export function ocrBatchInterruptedReferenceId(jobId: string, pageIds: string[]): string {
  return `ocr-batch-interrupted:${jobId}:${pageSetDigest(pageIds)}`;
}

/** `referenceId` i-tého odmítnutého pokusu serverového fallbacku dávky. */
export function declinedAttemptReferenceId(batchReferenceId: string, index: number): string {
  return `${batchReferenceId}:declined:${index}`;
}

function pageSetDigest(pageIds: string[]): string {
  return crypto
    .createHash('sha256')
    .update([...pageIds].sort().join(','))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Kolik prvních stránek dávky se vejde do volného kreditu, když se rezervuje
 * maximální cena dávky (`holdFor`). 0 = nestačí ani na jednu stránku.
 */
export function affordablePageCount(
  pageCount: number,
  available: number,
  holdFor: (pageCount: number) => number,
): number {
  for (let n = pageCount; n >= 1; n--) {
    if (holdFor(n) <= available) return n;
  }
  return 0;
}

/** Položkám vyúčtování doplní svazek (cena svazku z ledgeru, BIL-11). */
function withCollection(collectionId: string | null, charges: CreditCharge[]): CreditCharge[] {
  return charges.map((c) => ({ ...c, collectionId }));
}

/** `referenceId` odečtu za deduplikovanou kopii – stránka + zdrojový dokument. */
export function dedupReferenceId(pageId: string, sourceDocumentId: string): string {
  return `dedup:${pageId}:${sourceDocumentId}`;
}

/**
 * Položka vyúčtování za odmítnutý pokus, pokud ho účtuje Anthropic
 * (`isRefusalBilled`): odmítnutí uprostřed výstupu vždy, odmítnutí před
 * výstupem jen v účtovaných kategoriích. Idempotenci drží `referenceId`.
 */
function refusalCharges(
  attempt: OcrAttemptUsage,
  referenceId: string,
  description: string,
): CreditCharge[] {
  if (!isRefusalBilled(attempt.outputTokens, attempt.category)) return [];
  if (attempt.inputTokens + attempt.outputTokens <= 0) return [];
  return [
    {
      referenceId,
      description,
      model: attempt.model,
      inputTokens: attempt.inputTokens,
      outputTokens: attempt.outputTokens,
    },
  ];
}

/**
 * Položky za pokusy, které v řetězci serverového fallbacku odmítl předchozí
 * model (top-level usage je nepokrývá). Každý zvlášť, sazbou svého modelu
 * a s klíčem odvozeným od klíče dávky – opakované zpracování po restartu
 * neúčtuje dvakrát.
 */
function declinedAttemptCharges(
  attempts: OcrAttemptUsage[],
  description: string,
  batchReferenceId: string,
): CreditCharge[] {
  return attempts.flatMap((attempt, i) =>
    refusalCharges(
      attempt,
      declinedAttemptReferenceId(batchReferenceId, i),
      `${description} – odmítnutý pokus (${attempt.model})`,
    ),
  );
}

/**
 * Překlad, ze kterého se dokument překládá do dalšího jazyka: nejstarší překlad
 * v jazyce ze seznamu jazyků překladu (typicky ten z OCR). Překlad pod historickým
 * kódem mimo seznam se přeskočí, pokud má dokument vedle něj platný; když platný
 * není žádný, vrátí se nejstarší a `translateExistingDocument` na něm skončí
 * chybou stránky (bez rezervace a volání). `oldestFirst` = seřazeno od nejstaršího.
 */
export function pickTranslationSource<T extends { language: string }>(
  oldestFirst: readonly T[],
): T | undefined {
  return oldestFirst.find((tr) => isTranslationLanguage(tr.language)) ?? oldestFirst[0];
}

/**
 * Zdroj pro překlad existujícího dokumentu do dalšího jazyka: kontext, glosář
 * a překlady od nejstaršího (zdroj z nich vybere `pickTranslationSource`).
 * Načítá se až pro stránku, která se opravdu překládá – ne pro každou stránku jobu.
 */
async function loadTranslationSource(documentId: string): Promise<{
  id: string;
  context: string;
  glossary: { term: string; definition: string }[];
  translations: { language: string; text: string }[];
} | null> {
  return prisma.document.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      context: true,
      glossary: { select: { term: true, definition: true } },
      translations: {
        select: { language: true, text: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
}

/**
 * Naparsuje odpověď modelu s přeloženým dokumentem. Vrací null, když výstup
 * nejde naparsovat ani tolerantním parserem, není to objekt, nebo v něm chybí
 * neprázdný `translation`. Kontext a glosář jsou volitelné.
 */
export function parseTranslatedDocument(text: string): {
  translation: string;
  context: string;
  glossary: { term: string; definition: string }[];
} | null {
  let raw: unknown;
  try {
    raw = parseJsonObjectLenient(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.translation !== 'string' || obj.translation.trim() === '') return null;
  const glossary = Array.isArray(obj.glossary)
    ? (obj.glossary as unknown[]).filter(
        (g): g is { term: string; definition: string } =>
          typeof g === 'object' &&
          g !== null &&
          typeof (g as { term?: unknown }).term === 'string' &&
          typeof (g as { definition?: unknown }).definition === 'string',
      )
    : [];
  return {
    translation: obj.translation,
    context: typeof obj.context === 'string' ? obj.context : '',
    glossary,
  };
}

/**
 * Translate an existing document's translation, context, and glossary
 * from one language to another using Claude Sonnet.
 */
async function translateExistingDocument(
  jobId: string,
  userId: string,
  doc: { id: string; context: string; glossary: { term: string; definition: string }[] },
  sourceTranslation: { language: string; text: string },
  targetLanguage: TranslationLanguage,
  collectionLabel: string,
  collectionId: string | null,
): Promise<void> {
  const targetLang = LANGUAGE_NAMES[targetLanguage];
  // Zdrojový jazyk je z DB – překlad uložený pod kódem mimo seznam (starší data)
  // se do promptu nedostane; stránka skončí chybou bez rezervace a bez volání.
  const sourceLanguage = requireTranslationLanguage(
    sourceTranslation.language,
    'Jazyk uloženého překladu dokumentu',
  );

  await prisma.processingJob.update({
    where: { id: jobId },
    data: { currentStep: `Překládám do ${targetLang}…` },
  });

  // Jeden prompt přeloží překlad, kontext i glosář
  const prompt = buildTranslateDocumentPrompt({
    sourceLanguage,
    targetLanguage,
    translation: sourceTranslation.text,
    context: doc.context,
    glossary: doc.glossary,
  });

  // Rezervace před voláním a vyúčtování hned po něm (BIL-1) – spotřeba vznikla,
  // i když se výsledek neuloží. Deterministický referenceId (bez Date.now()) –
  // opakovaný běh neúčtuje dvakrát. Bez volného kreditu se volání nespustí
  // (InsufficientCreditError skončí jako chyba stránky).
  const { response, billing } = await createBilledMessage(
    {
      userId,
      jobId,
      referenceId: `translate-doc-${jobId}-${doc.id}-${targetLanguage}`,
      description: `Překlad dokumentu ${doc.id}${collectionLabel}`,
      collectionId,
    },
    {
      model: TEXT_MODEL,
      maxTokens: LLM_MAX_TOKENS.translateDocument,
      messages: [{ role: 'user', content: prompt }],
    },
  );

  // Useknutý (max_tokens) nebo odmítnutý výstup se neukládá – jinak by se jako
  // překlad uložil i surový neúplný JSON (`{"translation": "…`).
  if (response.stopReason !== 'end_turn') {
    throw new JobError(
      response.stopReason === 'refusal' ? 'model_refused' : 'output_truncated',
      `Model nevrátil kompletní překlad (${response.stopReason ?? 'neznámý důvod'}) – překlad se neuložil`,
    );
  }

  // Tolerantní parser (```json ploty, okolní text, neescapované uvozovky a nové
  // řádky). Když neuspěje nebo chybí překlad, NIC se neukládá – dřív se jako
  // překlad uložila surová odpověď (`{"translation": "…`). Spotřeba je už
  // vyúčtovaná výše.
  const parsed = parseTranslatedDocument(response.text);
  if (!parsed) {
    console.warn(
      `[Worker] Unparseable translation output for document ${doc.id} ` +
        `(${response.text.length} chars, ${response.model}) – not saved`,
    );
    throw new JobError('unknown', TRANSLATION_UNPARSEABLE_MESSAGE);
  }

  // Překlad v cílovém jazyce tu běžně ještě není (stránka se jinak přeskočí). Kdyby
  // mezitím vznikl (souběžný job, ruční úprava) a měl vlastní kontext, upsert by
  // ho přepsal – předchozí neprázdný kontext proto jde do historie.
  const overwritten = await prisma.translation.findUnique({
    where: { documentId_language: { documentId: doc.id, language: targetLanguage } },
    select: { context: true },
  });
  if (overwritten?.context && overwritten.context !== (parsed.context || null)) {
    await createVersion(
      doc.id,
      `context:${targetLanguage}`,
      overwritten.context,
      'ai_regenerate',
      response.model,
    );
  }

  // Save the translated content
  await prisma.translation.upsert({
    where: { documentId_language: { documentId: doc.id, language: targetLanguage } },
    update: {
      text: parsed.translation,
      context: parsed.context || null,
      glossaryJson: parsed.glossary.length > 0 ? JSON.stringify(parsed.glossary) : null,
      model: response.model,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      chargedCredits: chargedCreditsOf(billing),
    },
    create: {
      documentId: doc.id,
      language: targetLanguage,
      text: parsed.translation,
      context: parsed.context || null,
      glossaryJson: parsed.glossary.length > 0 ? JSON.stringify(parsed.glossary) : null,
      model: response.model,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      chargedCredits: chargedCreditsOf(billing),
    },
  });

  // Posunout Document.updatedAt – podle něj `ais push` detekuje, že se překlad
  // na serveru změnil (Translation vlastní updatedAt nemá).
  await prisma.document.update({
    where: { id: doc.id },
    data: { updatedAt: new Date() },
    select: { id: true },
  });
}
