import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { requireCredit } from '@/lib/infrastructure/credit';
import { runningJobConflict } from '@/lib/infrastructure/running-job';
import { LLM_MAX_TOKENS, TEXT_MODEL, reservationCredits } from '@ai-sedlacek/shared';
import { contextLanguageFromRequest, getApiTranslations } from '@/lib/infrastructure/api-locale';

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Generate collection context from transcriptions of selected pages.
 * Enqueues a job for the VPS worker instead of calling Claude directly.
 * POST body: { pageIds: string[] }
 */
export async function POST(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: t('invalidJson') }, { status: 400 });
  }

  const { pageIds } = (body as { pageIds?: string[] }) ?? {};
  if (!Array.isArray(pageIds) || pageIds.length === 0) {
    return NextResponse.json({ error: t('missingPageIds') }, { status: 400 });
  }

  // Verify collection belongs to user
  const collection = await prisma.collection.findUnique({ where: { id } });
  if (!collection || collection.userId !== userId) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  // Stejná akce nad svazkem už běží → 409 s jejím jobId (před kontrolou kreditu,
  // jinak by běžící job svou rezervací vyvolal zavádějící credit_busy); běží-li
  // generování z jiných stránek, 409 bez jobId s hláškou „počkejte“
  const language = contextLanguageFromRequest(request);
  const running = await runningJobConflict(t, userId, {
    type: 'generate-context',
    collectionId: id,
    pageIds,
    language,
  });
  if (running) return running;

  // Předběžná kontrola volného kreditu (BIL-1): výstup kontextu se rezervuje
  // celý, vstup (přepisy stránek) dopočítá worker při závazné rezervaci.
  const noCredit = await requireCredit(
    request,
    t,
    userId,
    reservationCredits([TEXT_MODEL], 0, LLM_MAX_TOKENS.generateContext),
  );
  if (noCredit) return noCredit;

  // Create ProcessingJob for the worker to pick up
  const job = await prisma.processingJob.create({
    data: {
      userId,
      status: 'queued',
      type: 'generate-context',
      jobData: JSON.stringify({
        collectionId: id,
        pageIds,
        userId,
        // Kontext se vygeneruje v jazyce rozhraní uživatele (a uloží se s ním)
        language,
      }),
      totalPages: 2, // context generation + metadata extraction
      completedPages: 0,
      pageIds: [],
      collectionId: id,
      currentStep: 'Ve frontě — čeká na generování kontextu…',
    },
  });

  return NextResponse.json({ jobId: job.id });
}
