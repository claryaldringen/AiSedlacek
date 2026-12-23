'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { PageItem } from '@/components/FileGrid';
import type { Collection } from '@/components/Sidebar';
import { apiFetch } from '@/lib/infrastructure/api-client';
import { jobOutcomeMessageKey } from '@/lib/job-errors';
import { MAX_TRANSIENT_POLL_FAILURES, waitForJobEnd, type JobEnd } from '@/lib/job-follow';
import { MAX_SINGLE_PAGE_REFRESHES, jobProgressPercent, takeNewIds } from '@/lib/job-progress';
import { isProcessable } from '@/lib/page-actions';

interface UseProcessingJobOptions {
  pages: PageItem[];
  setPages: React.Dispatch<React.SetStateAction<PageItem[]>>;
  selected: Set<string>;
  collections: Collection[];
  loadingPages: boolean;
  locale: string;
  /**
   * Znovu načte právě zobrazený seznam stránek (bez spinneru). Volá se místo
   * N jednotlivých `GET /api/pages/:id` – po znovupřipojení k rozběhnutému jobu
   * a na jeho konci.
   */
  reloadPages: () => void;
}

interface UseProcessingJobReturn {
  processingPageIds: Set<string>;
  processingStep: string | undefined;
  processingProgress: number | undefined;
  isProcessing: boolean;
  /** Zpracuje aktuální výběr (tlačítko v liště). */
  handleProcessSelected: () => Promise<void>;
  /** Zpracuje konkrétní položky – stránky i svazky (kontextové menu). */
  handleProcessPages: (ids: readonly string[]) => Promise<void>;
  handleCancelProcessing: () => Promise<void>;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  error: string | null;
}

interface JobStatusResponse {
  jobId: string;
  status: 'running' | 'completed' | 'cancelled' | 'error';
  totalPages: number;
  completedPages: number;
  currentPageId: string | null;
  currentStep: string | null;
  errors: string[];
  /** Kód chyby jobu (JobErrorCode) – UI podle něj ukáže lokalizovanou hlášku. */
  errorCode?: string | null;
  pageIds: string[];
  progress: number;
  donePages: string[];
  errorPages: string[];
}

export function useProcessingJob({
  pages,
  setPages,
  selected,
  collections,
  loadingPages,
  locale,
  reloadPages,
}: UseProcessingJobOptions): UseProcessingJobReturn {
  const tWorkspace = useTranslations('workspace');
  const [processingPageIds, setProcessingPageIds] = useState<Set<string>>(new Set());
  const [processingStep, setProcessingStep] = useState<string | undefined>(undefined);
  const [processingProgress, setProcessingProgress] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);

  // Aktuální hodnoty pro stabilní callbacky (bez přeregistrace při každé změně)
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const collectionsRef = useRef(collections);
  collectionsRef.current = collections;
  const reloadPagesRef = useRef(reloadPages);
  reloadPagesRef.current = reloadPages;

  // Sledování běžícího jobu: přerušení pollu, pořadové číslo sledování (pozdě
  // doběhlý úklid starého jobu nesmí smazat stav nového) a odložený úklid stavu
  const pollControllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Track which pages have already been refreshed to avoid duplicate fetches
  const refreshedPagesRef = useRef<Set<string>>(new Set());

  /** Stop polling and the pending state cleanup */
  const stopPolling = useCallback((): void => {
    pollControllerRef.current?.abort();
    pollControllerRef.current = null;
    if (clearTimerRef.current !== null) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
  }, []);

  /** Refresh a single page from the API */
  const refreshPage = useCallback(
    async (pageId: string): Promise<void> => {
      try {
        const res = await apiFetch(`/api/pages/${pageId}`);
        if (res.ok) {
          const updated = (await res.json()) as PageItem;
          setPages((prev) => prev.map((p) => (p.id === pageId ? updated : p)));
        }
      } catch {
        // Stránka zůstane ve starém stavu; na konci jobu se seznam načte celý
      }
    },
    [setPages],
  );

  /**
   * Průběžný stav jobu → UI. `adopt` = první stav jobu, který nezaložilo toto
   * okno (znovupřipojení po reloadu, 409 – job už běží): zpracovávané stránky
   * se převezmou z jobu.
   */
  const applyStatus = useCallback(
    (data: JobStatusResponse, adopt: boolean): void => {
      setProcessingStep(data.currentStep ?? undefined);
      setProcessingProgress(jobProgressPercent(data.currentStep, data.progress));

      const donePages = Array.isArray(data.donePages) ? data.donePages : [];
      const errorPages = Array.isArray(data.errorPages) ? data.errorPages : [];
      const newlyDone = takeNewIds(refreshedPagesRef.current, donePages);
      const newlyError = takeNewIds(refreshedPagesRef.current, errorPages);

      if (adopt) {
        const finished = new Set([...donePages, ...errorPages]);
        const jobPageIds = Array.isArray(data.pageIds) ? data.pageIds : [];
        setProcessingPageIds(new Set(jobPageIds.filter((id) => !finished.has(id))));
      } else if (newlyDone.length > 0 || newlyError.length > 0) {
        const finished = new Set([...newlyDone, ...newlyError]);
        setProcessingPageIds((prev) => {
          const next = new Set(prev);
          for (const id of finished) next.delete(id);
          return next;
        });
      }

      if (newlyError.length > 0) {
        const failed = new Set(newlyError);
        setPages((prev) => prev.map((p) => (failed.has(p.id) ? { ...p, status: 'error' } : p)));
      }

      // Pár hotových stránek obnovit jednotlivě; víc najednou (po reloadu
      // uprostřed velkého jobu) jedním načtením seznamu místo N požadavků.
      if (newlyDone.length > MAX_SINGLE_PAGE_REFRESHES) {
        reloadPagesRef.current();
      } else {
        for (const pageId of newlyDone) void refreshPage(pageId);
      }
    },
    [setPages, refreshPage],
  );

  /** Konec jobu → hláška a stav kroku. */
  const applyEnd = useCallback(
    (end: JobEnd, last: JobStatusResponse | null): void => {
      if (end.unreachable) {
        // Stav se nepodařilo zjistit – job na serveru může běžet dál
        setProcessingStep(undefined);
        setProcessingProgress(undefined);
        setError(tWorkspace('jobStatusUnavailable'));
        return;
      }
      // Nečitelný job (404/403) – bez přečteného konce není co hlásit
      if (last === null || last.status !== end.status) return;

      if (end.status === 'completed') {
        setProcessingStep(tWorkspace('done'));
        setProcessingProgress(100);
        // Job doběhl, ale část stránek přeskočil kvůli kreditu → upozornit
        // s výzvou k dobití (jinak by přeskočené stránky zůstaly bez vysvětlení)
        const partialKey = jobOutcomeMessageKey('completed', end.errorCode, 'ocr');
        if (partialKey) setError(tWorkspace(partialKey));
      } else if (end.status === 'cancelled') {
        setProcessingStep(tWorkspace('processingCancelled'));
        setProcessingProgress(undefined);
        // Reset any remaining processing pages in local state
        const jobPageIds = new Set(Array.isArray(last.pageIds) ? last.pageIds : []);
        setPages((prev) =>
          prev.map((p) =>
            jobPageIds.has(p.id) && p.status === 'processing' ? { ...p, status: 'pending' } : p,
          ),
        );
      } else {
        // Známý kód (nedostatek kreditu, kredit blokovaný jiným zpracováním)
        // → hláška v jazyce UI (výzva k dobití, resp. ke spuštění později)
        const key = jobOutcomeMessageKey('error', end.errorCode, 'ocr');
        const errors = Array.isArray(last.errors) ? last.errors : [];
        setError(
          key
            ? tWorkspace(key)
            : errors.length > 0
              ? errors.join('; ')
              : tWorkspace('processingFailed'),
        );
        setProcessingStep(tWorkspace('error'));
      }
    },
    [setPages, tWorkspace],
  );

  /**
   * Sleduje job do konce. Dotazy na stav se řetězí (nepřekrývají se) a přechodná
   * chyba (síť, 5xx, 429) sledování nepřeruší – viz `waitForJobEnd`.
   */
  const followJob = useCallback(
    (jobId: string, options: { adopt: boolean }): void => {
      stopPolling();
      const runId = ++runIdRef.current;
      const controller = new AbortController();
      pollControllerRef.current = controller;
      refreshedPagesRef.current = new Set();
      setActiveJobId(jobId);

      let adopt = options.adopt;
      let last: JobStatusResponse | null = null;

      void waitForJobEnd(jobId, {
        fetchStatus: (id) =>
          apiFetch(`/api/pages/process/status?jobId=${encodeURIComponent(id)}`, {
            signal: controller.signal,
          }),
        signal: controller.signal,
        maxTransientFailures: MAX_TRANSIENT_POLL_FAILURES,
        onStatus: (data) => {
          last = data as JobStatusResponse;
          applyStatus(last, adopt);
          adopt = false;
        },
      }).then((end) => {
        // Přerušené sledování (unmount, nový job) už stav nemění
        if (controller.signal.aborted || runId !== runIdRef.current) return;
        pollControllerRef.current = null;
        setActiveJobId(null);
        applyEnd(end, last);
        // Jedno načtení seznamu místo GET pro každou stránku jobu
        reloadPagesRef.current();
        // Stav („Hotovo“) nechat chvíli viditelný; mezitím spuštěný nový job
        // si úklid zruší (stopPolling) a jeho stav se nesmaže
        clearTimerRef.current = setTimeout(() => {
          clearTimerRef.current = null;
          if (runId !== runIdRef.current) return;
          setProcessingPageIds(new Set());
          setProcessingStep(undefined);
          setProcessingProgress(undefined);
        }, 2000);
      });
    },
    [stopPolling, applyStatus, applyEnd],
  );

  // Cleanup polling on unmount
  useEffect(() => {
    return () => {
      stopPolling();
    };
  }, [stopPolling]);

  /** Start processing the given items (pages and collections) */
  const handleProcessPages = useCallback(
    async (ids: readonly string[]): Promise<void> => {
      // Expand selected collections into their page IDs
      const currentCollections = collectionsRef.current;
      const collectionIds = new Set(currentCollections.map((c) => c.id));
      const expandedPageIds = new Set<string>();
      const knownPages = new Map(pagesRef.current.map((p) => [p.id, p]));

      const foreignCollectionIds = new Set(
        currentCollections.filter((c) => c.canEdit === false).map((c) => c.id),
      );

      for (const id of ids) {
        // Cizí svazky (sdílený/veřejný workspace) zpracovávat nelze – API by vrátilo 403.
        if (foreignCollectionIds.has(id)) continue;
        if (collectionIds.has(id)) {
          try {
            const res = await apiFetch(`/api/collections/${id}`);
            if (res.ok) {
              const col = (await res.json()) as { pages: PageItem[] };
              for (const p of col.pages) {
                expandedPageIds.add(p.id);
                knownPages.set(p.id, p);
              }
            }
          } catch {
            // Svazek se nepodařilo načíst – jeho stránky se do jobu nezařadí
          }
        } else {
          expandedPageIds.add(id);
        }
      }

      const pageIds = Array.from(expandedPageIds).filter((id) => {
        const p = knownPages.get(id);
        return p !== undefined && isProcessable(p);
      });
      if (pageIds.length === 0) return;

      // Původní stavy – když se job nezaloží, optimistické „zpracovává se“ se vrátí
      const previousStatus = new Map(pageIds.map((id) => [id, knownPages.get(id)!.status]));
      const restoreOptimistic = (): void => {
        setPages((prev) =>
          prev.map((p) => {
            const status = previousStatus.get(p.id);
            return status !== undefined && p.status === 'processing' ? { ...p, status } : p;
          }),
        );
      };

      // Toto okno už nějaký job sleduje (spuštění z kontextového menu během
      // zpracování): jeho stav se nemění, server rozhodne (typicky 409).
      const alreadyFollowing = pollControllerRef.current !== null;
      setError(null);
      if (!alreadyFollowing) {
        // Nový job: odložený úklid po předchozím už nesmí smazat jeho stav
        stopPolling();
        runIdRef.current++;
        setProcessingPageIds(new Set(pageIds));
        setProcessingStep(tWorkspace('processingStarting'));
        setProcessingProgress(0);
        setPages((prev) =>
          prev.map((p) => (previousStatus.has(p.id) ? { ...p, status: 'processing' } : p)),
        );
      }

      try {
        const response = await apiFetch('/api/pages/process', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pageIds, language: locale, mode: 'transcribe+translate' }),
        });

        if (!response.ok) {
          const data = (await response.json().catch(() => ({}))) as {
            error?: string;
            jobId?: string;
          };
          // Už běží jiné zpracování: vybrané stránky se do něj nezařadily –
          // vrátit jim původní stav a sledovat běžící job (jeho stránky převezme
          // první přečtený stav).
          if (response.status === 409 && data.jobId) {
            if (data.error) setError(data.error);
            if (alreadyFollowing) return;
            restoreOptimistic();
            setProcessingPageIds(new Set());
            setProcessingStep(undefined);
            followJob(data.jobId, { adopt: true });
            return;
          }
          throw new Error(data.error ?? `HTTP ${response.status}`);
        }

        const data = (await response.json()) as { jobId: string };
        // (Když toto okno mezitím sledovalo jiný, právě doběhlý job, stránky
        // nového se převezmou z jeho prvního stavu.)
        followJob(data.jobId, { adopt: alreadyFollowing });
      } catch (err) {
        setError(err instanceof Error ? err.message : tWorkspace('processingFailed'));
        if (alreadyFollowing) return;
        setProcessingPageIds(new Set());
        setProcessingStep(undefined);
        setProcessingProgress(undefined);
        restoreOptimistic();
      }
    },
    [locale, setPages, stopPolling, followJob, tWorkspace],
  );

  /** Start processing selected pages */
  const handleProcessSelected = useCallback(
    (): Promise<void> => handleProcessPages(Array.from(selectedRef.current)),
    [handleProcessPages],
  );

  /** Cancel the current processing job */
  const handleCancelProcessing = useCallback(async (): Promise<void> => {
    if (!activeJobId) return;

    try {
      const res = await apiFetch('/api/pages/process/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: activeJobId, action: 'cancel' }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? tWorkspace('cancelFailed'));
      }
    } catch {
      // Zpracování běží dál – uživatel to musí vědět
      setError(tWorkspace('cancelFailed'));
    }
  }, [activeJobId, tWorkspace]);

  // ---- Reconnect to running job on page load ----
  const reconnectedRef = useRef(false);

  useEffect(() => {
    if (loadingPages || reconnectedRef.current) return;
    reconnectedRef.current = true;

    const checkForRunningJob = async (): Promise<void> => {
      try {
        const res = await apiFetch('/api/pages/process');
        if (!res.ok) return;

        const data = (await res.json()) as {
          status: string;
          jobId?: string;
          totalPages?: number;
          completedPages?: number;
          currentStep?: string;
          pageIds?: string[];
        };

        if (data.status === 'running' && data.jobId) {
          // There's an active job — start monitoring it
          // Use job's pageIds (covers all pages, not just currently displayed collection)
          const jobPageIds = data.pageIds ?? [];
          const processingPages =
            jobPageIds.length > 0
              ? jobPageIds
              : pagesRef.current.filter((p) => p.status === 'processing').map((p) => p.id);
          setProcessingPageIds(new Set(processingPages));
          setProcessingStep(data.currentStep ?? undefined);
          setProcessingProgress(
            data.totalPages && data.totalPages > 0
              ? Math.round(((data.completedPages ?? 0) / data.totalPages) * 100)
              : 0,
          );
          // První přečtený stav upřesní, které stránky jobu ještě běží – hotové
          // už jsou v právě načteném seznamu, znovu se po jedné nestahují
          followJob(data.jobId, { adopt: true });
        } else if (data.status === 'idle') {
          // No active job — stránky uvízlé ve stavu „processing“ obnovit jedním
          // načtením seznamu (ne požadavkem za každou)
          if (pagesRef.current.some((p) => p.status === 'processing')) reloadPagesRef.current();
        }
      } catch {
        // Bez znovupřipojení se stav jobu ukáže po dalším načtení stránky
      }
    };
    void checkForRunningJob();
  }, [loadingPages, followJob]);

  // Sledovaný job bez známých stránek (409, než dorazí první stav) je pořád zpracování
  const isProcessing = processingPageIds.size > 0 || activeJobId !== null;

  return {
    processingPageIds,
    processingStep,
    processingProgress,
    isProcessing,
    handleProcessSelected,
    handleProcessPages,
    handleCancelProcessing,
    setError,
    error,
  };
}
