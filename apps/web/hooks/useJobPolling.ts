'use client';

import { useCallback, useEffect, useRef } from 'react';
import { apiFetch } from '@/lib/infrastructure/api-client';
import { MAX_TRANSIENT_POLL_FAILURES, waitForJobEnd, type JobStatusData } from '@/lib/job-follow';

interface JobStatus extends JobStatusData {
  completedPages?: number;
  totalPages?: number;
  progress?: number;
  /** Chyby a poznámky jobu (česky, jen pro výpočty v UI – např. přeskočené dokumenty). */
  errors?: string[];
}

type JobOutcome = 'completed' | 'error' | 'cancelled';

interface PollJobOptions {
  intervalMs?: number;
  onStep?: (step: string) => void;
  onProgress?: (completed: number, total: number) => void;
  /**
   * Kód chyby ukončeného jobu: u `error` (např. `insufficient_credit`,
   * `credit_busy`) i u `completed`, který část stránek přeskočil (kód nese
   * důvod, např. nedostatek kreditu). Hlášku vybere `jobOutcomeMessageKey`.
   */
  onErrorCode?: (errorCode: string | null) => void;
  /** `errors` ukončeného jobu (u `error` i `completed`). */
  onErrors?: (errors: string[]) => void;
}

/**
 * Reusable hook for polling ProcessingJob status.
 * Returns a pollJob function that resolves when the job completes.
 *
 * Přechodná chyba (výpadek sítě, 5xx při deployi, 429) sledování nepřeruší –
 * placený job na serveru běží dál. Teprve po `MAX_TRANSIENT_POLL_FAILURES`
 * selháních v řadě, nebo když job nejde přečíst (404/403), skončí jako `error`.
 */
export function useJobPolling(): {
  pollJob: (jobId: string, options?: PollJobOptions) => Promise<JobOutcome>;
  stopPolling: () => void;
} {
  // Každé volání pollJob má vlastní AbortController – zastavení jednoho pollu
  // nesmí zrušit ostatní běžící.
  const controllersRef = useRef<Set<AbortController>>(new Set());

  // Přeruší všechny běžící polly; jejich Promise se vyřeší jako `cancelled`
  // (čekající await nikdy nezůstane viset).
  const stopPolling = useCallback(() => {
    const controllers = controllersRef.current;
    for (const controller of controllers) controller.abort();
    controllers.clear();
  }, []);

  // Úklid na unmount — zastav všechny rozběhnuté polly.
  useEffect(() => {
    const controllers = controllersRef.current;
    return () => {
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, []);

  const pollJob = useCallback(
    async (jobId: string, options?: PollJobOptions): Promise<JobOutcome> => {
      const controller = new AbortController();
      const controllers = controllersRef.current;
      controllers.add(controller);

      let last: JobStatus | null = null;
      try {
        const end = await waitForJobEnd(jobId, {
          fetchStatus: (id) =>
            apiFetch(`/api/pages/process/status?jobId=${encodeURIComponent(id)}`, {
              signal: controller.signal,
            }),
          signal: controller.signal,
          intervalMs: options?.intervalMs ?? 2000,
          maxTransientFailures: MAX_TRANSIENT_POLL_FAILURES,
          onStep: options?.onStep,
          onStatus: (data) => {
            last = data as JobStatus;
            if (last.completedPages != null && last.totalPages != null) {
              options?.onProgress?.(last.completedPages, last.totalPages);
            }
          },
        });

        // Kód i u `completed` – doběhlý job mohl část stránek přeskočit (kredit).
        // Jen u skutečně přečteného konce jobu (ne u vzdaného sledování).
        const finished = last as JobStatus | null;
        if (
          finished !== null &&
          finished.status === end.status &&
          (end.status === 'error' || end.status === 'completed')
        ) {
          options?.onErrorCode?.(end.errorCode);
          options?.onErrors?.(Array.isArray(finished.errors) ? finished.errors : []);
        }
        return end.status;
      } finally {
        controllers.delete(controller);
      }
    },
    [],
  );

  return { pollJob, stopPolling };
}
