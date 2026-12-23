/**
 * Řízené ukončení workeru (SIGTERM/SIGINT – deploy, `pm2 restart`, restart po
 * překročení `max_memory_restart`).
 *
 * Po signálu worker nebere nové joby a běžícím jobům nastaví příznak. Handlery
 * s více placenými kroky (OCR mezi dávkami, oprava kontextů mezi dokumenty) ho
 * kontrolují: rozpracovaný krok včetně vyúčtování a uložení nechají doběhnout,
 * zbytek vrátí do fronty (`requeueForShutdown`). Joby s jedním voláním prostě
 * doběhnou. Teprve pak proces skončí – zaplacený výstup se nezahodí.
 */

import { prisma } from '@ai-sedlacek/db';

/** `currentStep` jobu vráceného do fronty řízeným ukončením. */
export const SHUTDOWN_REQUEUED_STEP = 'Čeká na restart workeru…';

let shuttingDown = false;

/** Worker dostal signál k ukončení – handlery mají skončit na nejbližší hranici. */
export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function requestShutdown(): void {
  shuttingDown = true;
}

/** Jen pro testy. */
export function resetShutdownForTests(): void {
  shuttingDown = false;
}

/**
 * Vrátí běžící job do fronty kvůli řízenému ukončení – BEZ značky reclaimu:
 * restart workeru není pád jobu a nesmí se počítat do `MAX_RECLAIMS`. Zrušený
 * nebo chybou ukončený job se nemění (podmínka `status: 'running'`).
 *
 * Stránky, které job nestihl, vrací volající (`resetUnfinishedPages`); rezervace
 * kreditu uvolní `executeJob` po návratu handleru.
 *
 * @returns true, pokud se job vrátil do fronty
 */
export async function requeueForShutdown(jobId: string, jobData?: string): Promise<boolean> {
  const { count } = await prisma.processingJob.updateMany({
    where: { id: jobId, status: 'running' },
    data: {
      status: 'queued',
      currentStep: SHUTDOWN_REQUEUED_STEP,
      // Stav pro navázání (zbylé stránky OCR jobu) – viz `ocrJobDataForResume`
      ...(jobData !== undefined ? { jobData } : {}),
    },
  });
  if (count > 0) {
    console.log(`[Worker] Job ${jobId} re-queued for worker shutdown`);
  }
  return count > 0;
}

/**
 * Počká, až doběhnou všechny běžící joby, nejdéle `timeoutMs`.
 *
 * @returns true, když nic neběží; false při vypršení limitu
 */
export async function waitForIdle(
  activeCount: () => number,
  timeoutMs: number,
  pollMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (activeCount() > 0) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return true;
}
