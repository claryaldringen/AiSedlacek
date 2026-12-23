import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { requireCredit } from '@/lib/infrastructure/credit';
import { runningJobConflict } from '@/lib/infrastructure/running-job';
import {
  LLM_MAX_TOKENS,
  TEXT_MODEL,
  estimateInputTokens,
  isTranslationLanguage,
  reservationCredits,
} from '@ai-sedlacek/shared';

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Translate collection context to another language.
 * Enqueues a job for the VPS worker.
 * POST body: { targetLanguage: string }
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

  const { targetLanguage } = (body as { targetLanguage?: unknown }) ?? {};
  if (!isTranslationLanguage(targetLanguage)) {
    return NextResponse.json({ error: t('unsupportedLanguage') }, { status: 400 });
  }

  const collection = await prisma.collection.findUnique({ where: { id } });
  if (!collection || collection.userId !== userId) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  if (!collection.context || collection.context.trim().length === 0) {
    return NextResponse.json({ error: 'No context to translate' }, { status: 400 });
  }

  // Kontext už v cílovém jazyce je – překlad by byl placené volání bez užitku.
  // Neurčený jazyk kontextu se bere jako čeština (stejně jako v UI a v promptu).
  if ((collection.contextLanguage ?? 'cs') === targetLanguage) {
    return NextResponse.json({ error: t('contextAlreadyInLanguage') }, { status: 400 });
  }

  // Stejná akce nad svazkem už běží → 409 s jejím jobId (před kontrolou kreditu);
  // překlad do jiného jazyka → 409 bez jobId s hláškou „počkejte“
  const running = await runningJobConflict(t, userId, {
    type: 'translate-context',
    collectionId: id,
    targetLanguage,
  });
  if (running) return running;

  // Předběžná kontrola volného kreditu na rezervaci překladu (BIL-1); dřív tento
  // endpoint zůstatek nekontroloval vůbec.
  const noCredit = await requireCredit(
    request,
    t,
    userId,
    reservationCredits(
      [TEXT_MODEL],
      estimateInputTokens(collection.context),
      LLM_MAX_TOKENS.translateContext,
    ),
  );
  if (noCredit) return noCredit;

  const job = await prisma.processingJob.create({
    data: {
      userId,
      status: 'queued',
      type: 'translate-context',
      jobData: JSON.stringify({
        collectionId: id,
        targetLanguage,
        userId,
      }),
      totalPages: 1,
      completedPages: 0,
      pageIds: [],
      collectionId: id,
      currentStep: 'Queued — waiting for context translation…',
    },
  });

  return NextResponse.json({ jobId: job.id });
}
