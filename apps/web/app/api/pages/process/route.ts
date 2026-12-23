import { NextRequest } from 'next/server';

import { prisma } from '@/lib/infrastructure/db';
import type { ProcessingMode } from '@ai-sedlacek/ocr';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { requireCredit } from '@/lib/infrastructure/credit';
import { minimumJobCredit } from '@/lib/infrastructure/ocr-job-credit';
import { getOwnedCollection } from '@/lib/infrastructure/authz';
import { isTranslationLanguage } from '@ai-sedlacek/shared';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';

// Strop počtu stránek v jednom jobu – bez něj šlo poslat libovolně dlouhé pole
// do `id IN (…)` a do `ProcessingJob.pageIds`. UI posílá celý svazek jedním
// požadavkem, strop proto musí pokrýt i velmi rozsáhlý rukopis.
const MAX_PAGE_IDS = 10_000;

// ── POST: Start processing (worker picks up queued ProcessingJob) ──

export async function POST(request: NextRequest): Promise<Response> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: t('invalidJson') }, { status: 400 });
  }

  if (typeof body !== 'object' || body === null || !('pageIds' in body)) {
    return Response.json({ error: t('missingPageIds') }, { status: 400 });
  }

  const {
    pageIds,
    language,
    mode: rawMode,
    collectionId: rawCollectionId,
    regenerate: rawRegenerate,
  } = body as {
    pageIds: unknown;
    language?: unknown;
    mode?: unknown;
    collectionId?: unknown;
    regenerate?: unknown;
  };
  // Přegenerování stránek, které už dokument mají: worker dokument nemaže,
  // ale přepíše ho na místě a předchozí obsah uloží jako verze.
  const regenerate = rawRegenerate === true;

  if (!Array.isArray(pageIds) || pageIds.length === 0) {
    return Response.json({ error: t('pageIdsNotArray') }, { status: 400 });
  }
  if (!pageIds.every((pid): pid is string => typeof pid === 'string' && pid !== '')) {
    return Response.json({ error: t('pageIdsNotArray') }, { status: 400 });
  }
  if (pageIds.length > MAX_PAGE_IDS) {
    return Response.json({ error: t('tooManyPageIds', { max: MAX_PAGE_IDS }) }, { status: 400 });
  }

  // Verify all pages belong to the current user
  const ownedPages = await prisma.page.findMany({
    where: { id: { in: pageIds }, userId },
    select: {
      id: true,
      collectionId: true,
      status: true,
      hash: true,
      document: { select: { translations: { select: { language: true } } } },
    },
  });
  const ownedIds = new Set(ownedPages.map((p) => p.id));
  // Cizí i neexistující stránka → 404 (403 by prozradilo, že cizí ID existuje).
  if (pageIds.some((pid) => !ownedIds.has(pid))) {
    return Response.json({ error: t('pageNotFound') }, { status: 404 });
  }
  // Archivované („smazané") stránky nezpracovávat – zápis výsledku by je
  // odarchivoval a ve veřejném svazku znovu zveřejnil. Pro klienta se chovají
  // jako neexistující.
  if (ownedPages.some((p) => p.status === 'archived')) {
    return Response.json({ error: t('pageNotFound') }, { status: 404 });
  }

  if (language !== undefined && language !== '' && !isTranslationLanguage(language)) {
    return Response.json({ error: t('unsupportedLanguage') }, { status: 400 });
  }
  const targetLang = isTranslationLanguage(language) ? language : 'cs';
  const processingMode: ProcessingMode =
    rawMode === 'translate' ? 'translate' : 'transcribe+translate';

  const collectionId =
    typeof rawCollectionId === 'string'
      ? rawCollectionId
      : (ownedPages[0]?.collectionId ?? undefined);

  // collectionId z requestu určuje kontext svazku pro OCR i blokaci souběžných
  // jobů – nesmí jít o cizí svazek.
  if (typeof rawCollectionId === 'string' && !(await getOwnedCollection(userId, rawCollectionId))) {
    return Response.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  // Block duplicate OCR for the same collection (context ordering requires sequential processing)
  if (collectionId) {
    const existingOcrJob = await prisma.processingJob.findFirst({
      where: {
        userId,
        status: { in: ['running', 'queued'] },
        type: 'ocr',
        collectionId,
      },
      select: { id: true },
    });
    if (existingOcrJob) {
      return Response.json(
        { error: t('processingAlreadyRunning'), jobId: existingOcrJob.id },
        { status: 409 },
      );
    }
  }

  // Stejné stránky nesmí běžet ve dvou jobech (dvojklik, dva příkazy `ais`) –
  // u stránek bez svazku výše uvedená kontrola nezabírá a výsledek by byl dvojí
  // Opus, dvojí účtování a stránka v chybě kvůli unique pageId.
  const overlappingJob = await prisma.processingJob.findFirst({
    where: {
      userId,
      status: { in: ['running', 'queued'] },
      type: 'ocr',
      pageIds: { hasSome: pageIds as string[] },
    },
    select: { id: true },
  });
  if (overlappingJob) {
    return Response.json(
      { error: t('processingAlreadyRunning'), jobId: overlappingJob.id },
      { status: 409 },
    );
  }

  // Předběžná kontrola kreditu (BIL-1) až za kontrolami souběhu: uživatel s běžícím
  // jobem dostane 409 s jeho jobId, ne 402. Minimum podle toho, co job opravdu
  // udělá (OCR, kopie, nebo jen překlad) – závazná rezervace je ve workeru před
  // každým voláním a při nízkém zůstatku dávky zmenší, případně zpracování zastaví.
  const minimum = await minimumJobCredit(userId, ownedPages, {
    language: targetLang,
    mode: processingMode,
    regenerate,
  });
  if (minimum !== null) {
    const noCredit = await requireCredit(request, t, userId, minimum);
    if (noCredit) return noCredit;
  }

  // Create ProcessingJob in DB with status 'queued' — worker picks it up
  const job = await prisma.processingJob.create({
    data: {
      userId,
      status: 'queued',
      totalPages: (pageIds as string[]).length,
      completedPages: 0,
      pageIds: pageIds as string[],
      language: targetLang,
      mode: processingMode,
      collectionId: collectionId ?? null,
      jobData: regenerate ? JSON.stringify({ regenerate: true }) : null,
      currentStep: 'Ve frontě — čeká na zpracování…',
    },
  });

  // Set all pages to status 'processing'
  // Prázdné stránky nechat 'blank' – worker je podle stavu přeskakuje; dřív je
  // tento update přepsal na 'processing' a worker je pak zbytečně posílal do OCR.
  await prisma.page.updateMany({
    where: { id: { in: pageIds as string[] }, status: { notIn: ['blank', 'archived'] } },
    data: { status: 'processing', errorMessage: null },
  });

  return Response.json({ jobId: job.id });
}

// ── GET: Check for running job (for reconnect support) ───────

export async function GET(): Promise<Response> {
  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  // Only reconnect to OCR jobs — non-OCR jobs (retranslate, generate-context, fix-contexts)
  // have their own polling loops started by the triggering UI action.
  const runningJob = await prisma.processingJob.findFirst({
    where: { userId, status: { in: ['running', 'queued'] }, type: 'ocr' },
    orderBy: { createdAt: 'desc' },
  });

  if (!runningJob) {
    return Response.json({ status: 'idle' });
  }

  return Response.json({
    status: 'running',
    jobId: runningJob.id,
    totalPages: runningJob.totalPages,
    completedPages: runningJob.completedPages,
    currentStep: runningJob.currentStep,
    errors: runningJob.errors,
    pageIds: runningJob.pageIds,
  });
}
