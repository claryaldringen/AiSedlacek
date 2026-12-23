import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { requireCredit } from '@/lib/infrastructure/credit';
import { runningJobConflict } from '@/lib/infrastructure/running-job';
import { countContextsToFix } from '@/lib/infrastructure/fix-contexts-count';
import {
  LLM_MAX_TOKENS,
  TEXT_MODEL,
  estimateInputTokens,
  reservationCredits,
} from '@ai-sedlacek/shared';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Fix document-level contexts against collection context.
 * Enqueues a job for the VPS worker instead of running SSE directly.
 * POST body: (none)
 */
export async function POST(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  // Verify collection belongs to user and has context
  const collection = await prisma.collection.findUnique({
    where: { id },
    include: {
      pages: {
        where: { status: 'done', document: { isNot: null } },
        select: { id: true },
      },
    },
  });

  if (!collection || collection.userId !== userId) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  if (!collection.context) {
    return NextResponse.json({ error: t('collectionHasNoContext') }, { status: 422 });
  }

  if (collection.pages.length === 0) {
    return NextResponse.json({ error: t('noProcessedDocuments') }, { status: 422 });
  }

  // Opravují se jen neprázdné kontexty – kontext dokumentu i vlastní kontexty
  // překladů; tentýž text na víc místech dokumentu je jedno volání modelu (stejná
  // pravidla jako ve workeru, `fixTargets`). Jen počet – texty se nepřenášejí.
  const contextsToFix = await countContextsToFix(id);
  if (contextsToFix === 0) {
    return NextResponse.json({ error: t('noDocumentContexts') }, { status: 422 });
  }

  // Stejná akce nad svazkem už běží → 409 s jejím jobId (před kontrolou kreditu)
  const running = await runningJobConflict(t, userId, { type: 'fix-contexts', collectionId: id });
  if (running) return running;

  // Předběžná kontrola volného kreditu na opravu aspoň prvního kontextu (BIL-1);
  // worker rezervuje před každým voláním a při nedostatku zbytek nezpracuje.
  const noCredit = await requireCredit(
    request,
    t,
    userId,
    reservationCredits(
      [TEXT_MODEL],
      estimateInputTokens(collection.context),
      LLM_MAX_TOKENS.fixContext,
    ),
  );
  if (noCredit) return noCredit;

  // Create ProcessingJob for the worker to pick up
  const job = await prisma.processingJob.create({
    data: {
      userId,
      status: 'queued',
      type: 'fix-contexts',
      jobData: JSON.stringify({
        collectionId: id,
        userId,
      }),
      totalPages: contextsToFix,
      completedPages: 0,
      pageIds: [],
      collectionId: id,
      currentStep: 'Ve frontě — čeká na opravu kontextů…',
    },
  });

  return NextResponse.json({ jobId: job.id });
}
