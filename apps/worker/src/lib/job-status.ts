/**
 * Závěrečný zápis stavu jobu a kontrola přerušení.
 */

import { prisma } from '@ai-sedlacek/db';
import { isShuttingDown } from './shutdown';

/**
 * Zapíše závěrečný stav jobu – jen pokud job pořád běží. Uživatel mohl job během
 * (minuty trvajícího) volání modelu zrušit; nepodmíněný zápis by `cancelled`
 * přepsal na `completed`.
 *
 * @returns true, pokud se stav zapsal
 */
export async function finishRunningJob(
  jobId: string,
  data: {
    status: 'completed' | 'error';
    currentStep: string;
    completedPages?: number;
    errors?: string[];
    errorCode?: string;
  },
): Promise<boolean> {
  const { count } = await prisma.processingJob.updateMany({
    where: { id: jobId, status: 'running' },
    data,
  });
  if (count === 0) {
    console.warn(`[Worker] Job ${jobId} is no longer running – final status not written`);
  }
  return count > 0;
}

/** Proč má handler skončit před dalším placeným krokem (null = pokračovat). */
export type JobInterruption = 'cancelled' | 'error' | 'shutdown';

/**
 * Kontrola před dalším placeným krokem: uživatel job zrušil, job mezitím skončil
 * chybou, nebo se worker řízeně ukončuje.
 */
export async function jobInterruption(jobId: string): Promise<JobInterruption | null> {
  const job = await prisma.processingJob.findUnique({
    where: { id: jobId },
    select: { status: true },
  });
  if (job?.status === 'cancelled') return 'cancelled';
  if (job?.status === 'error') return 'error';
  return isShuttingDown() ? 'shutdown' : null;
}
