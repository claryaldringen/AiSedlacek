/**
 * Processing Worker — polls the PostgreSQL queue (ProcessingJob) and processes queued jobs.
 *
 * Concurrency model:
 * - Jobs run in parallel by default
 * - OCR jobs for the SAME collection run sequentially (to preserve page context)
 * - Everything else (retranslate, generate-context, fix-contexts, OCR of different
 *   collections) runs concurrently
 *
 * Shutdown (SIGTERM/SIGINT): stop claiming jobs, let running jobs reach a safe
 * boundary (see lib/shutdown.ts), then exit. PM2 `kill_timeout` must be longer
 * than SHUTDOWN_TIMEOUT_MS (ecosystem.config.cjs).
 *
 * Run: npm start (or npm run dev for watch mode)
 */

import { prisma } from '@ai-sedlacek/db';
import { releaseJobHolds } from '@ai-sedlacek/db/billing';
import { processPages } from './handlers/process-pages';
import { handleRetranslate } from './handlers/retranslate';
import { handleGenerateContext } from './handlers/generate-context';
import { handleFixContexts } from './handlers/fix-contexts';
import { handleTranslateContext } from './handlers/translate-context';
import { reclaimStuckJobs, STALE_JOB_MS } from './lib/reclaim';
import { parseOcrJobOptions } from './lib/job-options';
import { assertLlmProviderAllowed } from './lib/startup-checks';
import { handleJobFailure } from './lib/job-failure';
import { requestShutdown, waitForIdle } from './lib/shutdown';
import { configureSharp } from './lib/sharp-config';

// Fail-fast na nebezpečnou konfiguraci dřív, než worker začne brát joby (SEC-12)
try {
  assertLlmProviderAllowed();
} catch (err) {
  console.error(`[Worker] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

configureSharp();

const POLL_INTERVAL_MS = 3000;
const MAX_CONCURRENT_JOBS = 5;
// Jak dlouho po signálu čekat na běžící joby. Musí být kratší než `kill_timeout`
// v ecosystem.config.cjs (300 s), jinak PM2 pošle SIGKILL dřív.
const SHUTDOWN_TIMEOUT_MS = 4 * 60 * 1000;
let running = true;

// Joby běžící v tomto procesu – limit souběhu, čekání při ukončení a výjimka
// z periodického úklidu (reclaimStuckJobs).
const activeJobIds = new Set<string>();

// Track which collections have an active OCR job (to keep OCR sequential per collection)
const activeOcrCollections = new Set<string>();

async function executeJob(job: {
  id: string;
  userId: string;
  type: string;
  totalPages: number;
  pageIds: string[];
  collectionId: string | null;
  language: string;
  mode: string;
  jobData: string | null;
}): Promise<void> {
  const jobType = job.type || 'ocr';
  const collectionKey = job.collectionId ?? job.id;
  console.log(`[Worker] Processing job ${job.id} (type: ${jobType}, collection: ${collectionKey})`);

  try {
    switch (jobType) {
      case 'ocr':
        await processPages({
          jobId: job.id,
          userId: job.userId,
          pageIds: job.pageIds,
          collectionId: job.collectionId ?? undefined,
          language: job.language,
          mode: job.mode as 'transcribe+translate' | 'translate',
          regenerate: parseOcrJobOptions(job.jobData).regenerate,
        });
        break;

      case 'retranslate':
        await handleRetranslate(job.id, JSON.parse(job.jobData!));
        break;

      case 'generate-context':
        await handleGenerateContext(job.id, JSON.parse(job.jobData!));
        break;

      case 'fix-contexts':
        await handleFixContexts(job.id, JSON.parse(job.jobData!));
        break;

      case 'translate-context':
        await handleTranslateContext(job.id, JSON.parse(job.jobData!));
        break;

      default:
        throw new Error(`Neznámý typ jobu: ${jobType}`);
    }
    console.log(`[Worker] Job ${job.id} (${jobType}) finished`);
  } catch (err) {
    // Chyba s kódem pro UI (kredit blokovaný jinou akcí = credit_busy), viz job-failure.ts
    await handleJobFailure({ id: job.id, type: jobType, pageIds: job.pageIds }, err);
  } finally {
    // Pojistka (BIL-1): rezervace, kterou job nevyúčtoval ani neuvolnil (chyba
    // mezi rezervací a voláním), nesmí blokovat kredit až do úklidu po TTL.
    await releaseJobHolds([job.id]).catch((err: unknown) => {
      console.error(
        `[Worker] Release of holds for job ${job.id} failed:`,
        err instanceof Error ? err.message : err,
      );
    });
    activeJobIds.delete(job.id);
    if (jobType === 'ocr') {
      activeOcrCollections.delete(collectionKey);
    }
  }
}

let lastStaleSweep = 0;

async function pollForJobs(): Promise<void> {
  while (running) {
    try {
      // Periodic backstop sweep for jobs orphaned while the worker kept running.
      if (Date.now() - lastStaleSweep > STALE_JOB_MS) {
        lastStaleSweep = Date.now();
        await reclaimStuckJobs(false, activeJobIds);
      }

      if (activeJobIds.size >= MAX_CONCURRENT_JOBS) {
        // At capacity — wait before polling
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        continue;
      }

      const jobs = await prisma.processingJob.findMany({
        where: { status: 'queued' },
        orderBy: { createdAt: 'asc' },
        take: 10,
      });

      for (const job of jobs) {
        if (!running || activeJobIds.size >= MAX_CONCURRENT_JOBS) break;

        const jobType = job.type || 'ocr';
        const collectionKey = job.collectionId ?? job.id;

        // OCR jobs for the same collection must be sequential
        if (jobType === 'ocr' && activeOcrCollections.has(collectionKey)) {
          continue; // Skip — another OCR for this collection is running
        }

        // Claim the job atomically
        const claimed = await prisma.processingJob.updateMany({
          where: { id: job.id, status: 'queued' },
          data: { status: 'running', currentStep: 'Spouštím zpracování…' },
        });

        if (claimed.count === 0) continue;

        // Signál k ukončení přišel během claimu – job vrátit, nespouštět.
        if (!running) {
          await prisma.processingJob.updateMany({
            where: { id: job.id, status: 'running' },
            data: { status: 'queued', currentStep: null },
          });
          break;
        }

        // Track and launch concurrently
        activeJobIds.add(job.id);
        if (jobType === 'ocr') {
          activeOcrCollections.add(collectionKey);
        }
        void executeJob(job);
      }
    } catch (err) {
      // Jen log a další pokus za POLL_INTERVAL_MS. Prisma se po výpadku připojí
      // sama; `$disconnect()` by tu ukončil spojení i běžícím jobům uprostřed
      // transakcí (vyúčtování, uložení výsledku).
      console.error('[Worker] Poll error:', err instanceof Error ? err.message : err);
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

// Graceful shutdown
let shutdownStarted = false;

async function shutdown(signal: string): Promise<void> {
  if (shutdownStarted) return;
  shutdownStarted = true;
  running = false;
  requestShutdown();
  console.log(
    `[Worker] ${signal} – shutting down, waiting for ${activeJobIds.size} running job(s) ` +
      `(max ${SHUTDOWN_TIMEOUT_MS / 1000}s)…`,
  );

  const idle = await waitForIdle(() => activeJobIds.size, SHUTDOWN_TIMEOUT_MS);
  if (idle) {
    console.log('[Worker] All jobs finished, exiting');
  } else {
    // Zbylé joby zůstanou `running` a vrátí je startovní reclaim (se značkou –
    // job, který nedoběhne ani za limit, se do MAX_RECLAIMS počítat má).
    console.error(
      `[Worker] Shutdown timeout – exiting with ${activeJobIds.size} job(s) still running: ` +
        [...activeJobIds].join(', '),
    );
  }
  await prisma.$disconnect().catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// Never let a stray rejection/exception silently kill the worker without a trace.
process.on('unhandledRejection', (reason) => {
  console.error('[Worker] Unhandled rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Worker] Uncaught exception:', err);
});

console.log(
  `[Worker] Started — polling every ${POLL_INTERVAL_MS / 1000}s, max ${MAX_CONCURRENT_JOBS} concurrent jobs`,
);

// Recover jobs orphaned by a previous crash before we start polling.
void reclaimStuckJobs(true).then(() => pollForJobs());
