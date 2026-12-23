'use client';

import { useState, useCallback, useEffect, useRef, useMemo, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { useRouter } from '@/i18n/navigation';
import { useTranslations, useLocale } from 'next-intl';
import { AppShell } from '@/components/AppShell';
import { Toolbar } from '@/components/Toolbar';
import { FileGrid, type PageItem } from '@/components/FileGrid';
import { FileList } from '@/components/FileList';
import { ImportDialog, type UploadedPage } from '@/components/ImportDialog';
import { DocumentPanel } from '@/components/DocumentPanel';
import { CollectionContextDialog } from '@/components/CollectionContextDialog';
import { ShareDialog } from '@/components/ShareDialog';
import type { Collection, Workspace } from '@/components/Sidebar';
import type { DocumentResult } from '@/components/ResultViewer';
import { useDesktopSelection } from '@/hooks/useDesktopSelection';
import { useProcessingJob } from '@/hooks/useProcessingJob';
import { useJobPolling } from '@/hooks/useJobPolling';
import { useWorkspaceKeyboard } from '@/hooks/useWorkspaceKeyboard';
import { CollectionMetadataEditor } from '@/components/CollectionMetadataEditor';
import { CreateCollectionDialog } from '@/components/CreateCollectionDialog';
import { CreateWorkspaceDialog } from '@/components/CreateWorkspaceDialog';
import { fixContextsCreditMessage, jobOutcomeMessageKey } from '@/lib/job-errors';
import { jobToFollow } from '@/lib/job-follow';
import { JoinWorkspaceDialog } from '@/components/JoinWorkspaceDialog';
import { ManageWorkspaceDialog } from '@/components/ManageWorkspaceDialog';
import ReactMarkdown from 'react-markdown';
import { SAFE_MARKDOWN_COMPONENTS } from '@/lib/markdown';
import remarkGfm from 'remark-gfm';
import { apiFetch, apiFetchOk } from '@/lib/infrastructure/api-client';
import { isReadOnly, readCanEdit, type EditAccess } from '@/lib/read-only';
import { formatCzk } from '@/lib/pricing';
import { addChatUsageToDocument } from '@/lib/chat-usage';
import { PanelLoadGuard, applyResultPatch, applyResultUpdate } from '@/lib/panel-result';
import {
  getSearchNavigation,
  gridSearchResults,
  resultsForKey,
  searchKey,
  type SearchResultsState,
} from '@/lib/search-navigation';
import { visibleContext, visibleGlossary, visibleTranslation } from '@/lib/visible-translation';
import { countRejected, mapWithConcurrency } from '@/lib/concurrency';
import { pageName } from '@/lib/filename';
import { LatestRequest } from '@/lib/latest-request';
import {
  changedOrders,
  isHardDelete,
  isProcessable,
  planDelete,
  reorderPages,
} from '@/lib/page-actions';

/** Stránek na jeden požadavek detekce prázdných stran (strop serveru je 1000). */
const DETECT_BLANK_CHUNK = 200;

/** Nejvyšší počet souběžných požadavků při hromadných úpravách stránek. */
const BULK_CONCURRENCY = 6;

/** Výsledek hledání pro jednu stránku (`/api/pages/search`). */
interface SearchHit {
  matches: number;
  snippet: string;
  collectionId: string | null;
  collectionName: string | null;
}

/** Shape of a document API response with translations */
interface DocApiResponse {
  id: string;
  transcription: string;
  detectedLanguage: string;
  context: string;
  hash?: string;
  translations: {
    language: string;
    text: string;
    context?: string | null;
    glossaryJson?: string | null;
    // Model a tokeny: null u cizího dokumentu (útrata vlastníka)
    model?: string | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    chargedCredits?: number | null;
  }[];
  glossary: { term: string; definition: string }[];
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  /** Skutečně odečtené kredity (BIL-11); null u starších dokumentů. */
  chargedCredits?: number | null;
  processingTimeMs?: number;
  createdAt?: string;
  updatedAt?: string;
  /** Jen vlastník; chybí-li (starší API), bere se true. */
  canEdit?: boolean;
}

/** Map a document API response + page metadata into a DocumentResult */
function mapDocToResult(
  doc: DocApiResponse,
  page: {
    mimeType?: string | null;
    fileSize?: number | null;
    width?: number | null;
    height?: number | null;
    createdAt?: string;
  },
  locale: string,
  cached: boolean,
): DocumentResult | null {
  // Cizí dokument (canEdit false) si uživatel nemůže nechat přeložit do svého
  // jazyka – ukázat aspoň existující překlad v jiném jazyce (tentýž, ve kterém
  // hledá /api/pages/search).
  const translation = visibleTranslation(doc.translations, locale, doc.canEdit !== false);
  if (!translation) return null;
  const context = visibleContext(translation, doc.context);
  // Poškozený glossaryJson nesmí znemožnit otevření dokumentu → glosář dokumentu
  const glossary = visibleGlossary(translation, doc.glossary);

  return {
    id: doc.id,
    transcription: doc.transcription,
    detectedLanguage: doc.detectedLanguage,
    translation: translation?.text ?? '',
    translationLanguage: translation?.language ?? '',
    context,
    glossary,
    cached,
    model: doc.model,
    inputTokens: doc.inputTokens,
    outputTokens: doc.outputTokens,
    chargedCredits: doc.chargedCredits,
    processingTimeMs: doc.processingTimeMs,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    hash: doc.hash,
    mimeType: page.mimeType,
    fileSize: page.fileSize,
    width: page.width,
    height: page.height,
    pageCreatedAt: page.createdAt,
    translationModel: translation?.model,
    translationInputTokens: translation?.inputTokens,
    translationOutputTokens: translation?.outputTokens,
    translationChargedCredits: translation?.chargedCredits,
  };
}

export default function HomePage(): React.JSX.Element {
  return (
    <Suspense>
      <WorkspaceContent />
    </Suspense>
  );
}

function WorkspaceContent(): React.JSX.Element {
  const t = useTranslations('workspace');
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();

  // Workspace state
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loadingWorkspaces, setLoadingWorkspaces] = useState(true);
  const selectedWorkspaceId = searchParams.get('workspace');

  // Navigation state – synced with URL ?workspace=WSID&collection=CID
  const selectedCollectionId = searchParams.get('collection');
  const [collections, setCollections] = useState<Collection[]>([]);
  // Loading state managed internally by loadCollections callback
  const [, setLoadingCollections] = useState(true);

  // Pages
  const [pages, setPages] = useState<PageItem[]>([]);
  const [loadingPages, setLoadingPages] = useState(false);
  // Aktuální hodnoty pro stabilní callbacky (mřížka má memoizované karty –
  // handler závislý na `pages` by je při každé změně překreslil všechny)
  // a pro dlouhé operace, které po doběhnutí nesmí pracovat se svazkem
  // z doby svého spuštění.
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const selectedCollectionIdRef = useRef(selectedCollectionId);
  selectedCollectionIdRef.current = selectedCollectionId;
  const selectedWorkspaceIdRef = useRef(selectedWorkspaceId);
  selectedWorkspaceIdRef.current = selectedWorkspaceId;
  // Platí jen naposledy zahájené načtení (rychlé přepnutí svazků A → B)
  const [pagesLoad] = useState(() => new LatestRequest());
  const [collectionsLoad] = useState(() => new LatestRequest());

  // Oprávnění k úpravám otevřeného svazku (canEdit z GET /api/collections/:id) –
  // cizí svazek ze sdíleného workspace se zobrazí jen pro čtení.
  const [collectionAccess, setCollectionAccess] = useState<EditAccess | null>(null);

  // View mode
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');

  // Dialogs
  const [uploadOpen, setUploadOpen] = useState(false);
  const [contextDialogOpen, setContextDialogOpen] = useState(false);
  const [fixingContexts, setFixingContexts] = useState(false);
  const [fixingContextsProgress, setFixingContextsProgress] = useState<string | null>(null);
  const [translatingContext, setTranslatingContext] = useState(false);

  // Share dialog
  const [shareTarget, setShareTarget] = useState<{
    id: string;
    type: 'collection' | 'page';
    name: string;
    isPublic: boolean;
    slug: string | null;
  } | null>(null);

  // Blank detection
  const [detectingBlank, setDetectingBlank] = useState(false);

  // Generate context from selected pages
  const [generatingContext, setGeneratingContext] = useState(false);

  // Create collection dialog
  const [createCollectionDialogOpen, setCreateCollectionDialogOpen] = useState(false);

  // Create workspace dialog
  const [createWorkspaceDialogOpen, setCreateWorkspaceDialogOpen] = useState(false);
  const [joinWorkspaceDialogOpen, setJoinWorkspaceDialogOpen] = useState(false);
  const [manageWorkspaceId, setManageWorkspaceId] = useState<string | null>(null);

  // Search
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  // Výsledky s klíčem výrazu, pro který přišly (searchKey) – během psaní se
  // podle výsledků předchozího výrazu nezvýrazňuje ani nelistuje
  const [searchResults, setSearchResults] = useState<SearchResultsState<SearchHit> | null>(null);
  // Zvyšuje se po uložení přepisu/překladu – hledání se zopakuje (nové počty shod)
  const [searchRevision, setSearchRevision] = useState(0);
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Výraz bez okrajových mezer – pro hledání, klíč výsledků i zvýraznění (pole
  // samo drží nezkrácený text, jinak by nešlo napsat mezeru mezi slovy)
  const q = searchQuery.trim();
  const currentSearchKey = isSearchOpen ? searchKey(q, selectedCollectionId, locale) : null;

  // Document panel
  const [panelPage, setPanelPage] = useState<PageItem | null>(null);
  const [panelResult, setPanelResult] = useState<DocumentResult | null>(null);
  const [panelLoading, setPanelLoading] = useState(false);
  // Naposledy otevíraná stránka panelu – pozdě doběhlé načtení (rychlé listování,
  // regenerace po přepnutí) se do panelu nezapíše
  const [panelLoad] = useState(() => new PanelLoadGuard());
  // Která stránka se právě přegenerovává – panel jiné stránky spinner neukazuje
  const [regeneratingPageId, setRegeneratingPageId] = useState<string | null>(null);
  const regeneratingPageIdRef = useRef<string | null>(null);
  const [regenerateStep, setRegenerateStep] = useState<string | undefined>(undefined);
  const [regenerateProgress, setRegenerateProgress] = useState<number | undefined>(undefined);
  // canEdit otevřené stránky (z GET /api/documents/:id, resp. /api/pages/:id).
  const [panelAccess, setPanelAccess] = useState<EditAccess | null>(null);

  // Drag-over for whole content area
  const [contentDragOver, setContentDragOver] = useState(false);
  const contentAreaRef = useRef<HTMLDivElement>(null);

  // Search — debounced API call. Výsledky závisí i na jazyku UI (API hledá jen
  // v překladu do něj). Odpověď na starší dotaz se zahodí; výsledky se uloží
  // s klíčem výrazu, takže stav „Hledám…“ trvá, dokud nedorazí ty aktuální.
  useEffect(() => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);

    const key = currentSearchKey;
    if (key === null) {
      setSearchResults(null);
      return;
    }

    const controller = new AbortController();
    searchTimeoutRef.current = setTimeout(async () => {
      const params = new URLSearchParams({ q });
      if (selectedCollectionId) {
        params.set('collectionId', selectedCollectionId);
      }
      try {
        const res = await apiFetch(`/api/pages/search?${params}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as {
          results: ({ pageId: string } & SearchHit)[];
          truncated?: boolean;
        };
        if (controller.signal.aborted) return;
        const map = new Map<string, SearchHit>();
        for (const r of data.results) {
          map.set(r.pageId, {
            matches: r.matches,
            snippet: r.snippet,
            collectionId: r.collectionId,
            collectionName: r.collectionName,
          });
        }
        setSearchResults({ key, results: map, truncated: data.truncated === true });
      } catch {
        // Chyba hledání se v panelu ukáže („Hledání selhalo“), ne jako „žádná shoda“
        if (!controller.signal.aborted) setSearchResults({ key, results: new Map(), failed: true });
      }
    }, 300);

    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
      controller.abort();
    };
    // currentSearchKey v sobě nese q, svazek i jazyk; searchRevision = nové počty po uložení
  }, [currentSearchKey, q, selectedCollectionId, searchRevision]);

  // Výsledky platné pro aktuální výraz (null = nehledá se, nebo se ještě hledá)
  const activeSearch = resultsForKey(searchResults, currentSearchKey);
  const searchPending = currentSearchKey !== null && activeSearch === null;

  // Collections visible only in "all" view (no specific collection selected)
  const visibleCollections = selectedCollectionId === null ? collections : [];

  // All selectable item IDs in visual order (collections first, then pages)
  const allItemIds = useMemo(() => {
    const ids: string[] = [];
    if (selectedCollectionId === null) {
      for (const col of collections) {
        ids.push(col.id);
      }
    }
    for (const page of pages) {
      ids.push(page.id);
    }
    return ids;
  }, [collections, pages, selectedCollectionId]);

  // Desktop selection hook
  const {
    selected,
    lastClickedId,
    handleItemClick,
    selectAll: handleSelectAll,
    deselectAll: handleDeselectAll,
    setSelected,
    selectRange,
    setAnchor,
  } = useDesktopSelection({ itemIds: allItemIds });

  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  // Tiché znovunačtení právě zobrazeného seznamu stránek (bez spinneru): po
  // hromadných úpravách, po doběhnutí jobu. Svazek se čte z refu až při volání,
  // takže dlouhá operace spuštěná ve svazku A nenačte A do mřížky svazku B.
  const loadPagesRef = useRef<
    (collectionId: string | null, options?: { silent?: boolean }) => Promise<void>
  >(async () => undefined);
  const reloadPages = useCallback((): void => {
    void loadPagesRef.current(selectedCollectionIdRef.current, { silent: true });
  }, []);

  // ---- Processing job hook (DB polling) ----
  const {
    processingPageIds,
    processingStep,
    processingProgress,
    isProcessing,
    handleProcessSelected,
    handleProcessPages,
    handleCancelProcessing,
    setError,
    error,
  } = useProcessingJob({
    pages,
    setPages,
    selected,
    collections,
    loadingPages,
    locale,
    reloadPages,
  });

  const { pollJob } = useJobPolling();

  // ---- Load workspaces ----
  const loadWorkspaces = useCallback(async (): Promise<void> => {
    setLoadingWorkspaces(true);
    try {
      const res = await apiFetch('/api/workspaces');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as Workspace[];
      setWorkspaces(data);
    } catch {
      // Bez hlášky by zůstala prázdná obrazovka bez vysvětlení
      setError(t('failedToLoadWorkspaces'));
    } finally {
      setLoadingWorkspaces(false);
    }
  }, [setError, t]);

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  // Auto-select home workspace when workspaces load and none is selected
  useEffect(() => {
    if (loadingWorkspaces || workspaces.length === 0) return;
    if (selectedWorkspaceId !== null) return;
    const home = workspaces.find((ws) => ws.type === 'home');
    if (home) {
      router.replace(`/workspace?workspace=${home.id}`);
    }
  }, [loadingWorkspaces, workspaces, selectedWorkspaceId, router]);

  // ---- Load collections (filtered by workspace) ----
  const loadCollections = useCallback(async (): Promise<void> => {
    // Workspace z refu: obnovení svazků po doběhnutí dlouhé operace (generování
    // kontextu, přesun stránek) nesmí načíst svazky workspace, ve kterém začala.
    const workspaceId = selectedWorkspaceIdRef.current;
    if (!workspaceId) return;
    // Odpověď pro dříve vybraný workspace se zahodí (rychlé přepnutí)
    const request = collectionsLoad.begin();
    setLoadingCollections(true);
    try {
      const res = await apiFetch(
        `/api/collections?workspaceId=${encodeURIComponent(workspaceId)}`,
        { signal: request.signal },
      );
      if (!request.isCurrent()) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as Collection[];
      if (!request.isCurrent()) return;
      setCollections(data);
    } catch {
      if (request.isCurrent()) setError(t('failedToLoadCollections'));
    } finally {
      if (request.isCurrent()) setLoadingCollections(false);
    }
  }, [collectionsLoad, setError, t]);

  useEffect(() => {
    void loadCollections();
  }, [loadCollections, selectedWorkspaceId]);

  // ---- Load pages ----
  // `silent` = obnovení už zobrazeného seznamu (bez spinneru místo mřížky).
  // Platí jen naposledy zahájené načtení: pozdní odpověď pro svazek A nesmí
  // přepsat mřížku svazku B, na který uživatel mezitím přepnul.
  const loadPages = useCallback(
    async (collectionId: string | null, options?: { silent?: boolean }): Promise<void> => {
      const request = pagesLoad.begin();
      if (!options?.silent) setLoadingPages(true);
      try {
        const url = collectionId !== null ? `/api/collections/${collectionId}` : '/api/pages';
        const res = await apiFetch(url, { signal: request.signal });
        if (!request.isCurrent()) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as
          | PageItem[]
          | { pages: PageItem[] }
          | { id: string; pages: PageItem[]; canEdit?: boolean };
        if (!request.isCurrent()) return;
        const canEditCollection = collectionId === null || readCanEdit(data);
        if (collectionId !== null) {
          setCollectionAccess({ id: collectionId, canEdit: canEditCollection });
        }

        // Pages with status 'done' but no translation in the current locale
        // should appear as 'pending' (needs translation)
        // U cizího svazku (jen pro čtení) neměnit – uživatel překlad doplnit nemůže
        // a stránku by viděl jako nezpracovanou.
        const adjustStatus = (pages: PageItem[]): PageItem[] =>
          pages.map((p) => {
            if (
              canEditCollection &&
              p.status === 'done' &&
              p.document &&
              !p.document.translations.some((tr) => tr.language === locale)
            ) {
              return { ...p, status: 'pending' };
            }
            return p;
          });

        if (Array.isArray(data)) {
          setPages(adjustStatus(data));
        } else if ('pages' in data) {
          setPages(adjustStatus((data as { pages: PageItem[] }).pages));
        }
      } catch {
        if (request.isCurrent()) setError(t('failedToLoadPages'));
      } finally {
        // Poslední načtení uklidí spinner i za přerušené předchozí (ne-tiché)
        if (request.isCurrent()) setLoadingPages(false);
      }
    },
    [locale, pagesLoad, setError, t],
  );
  loadPagesRef.current = loadPages;

  // Závislost na workspace: přepnutí kořen → kořen (svazek zůstává null) seznam
  // vyprázdní a bez ní by se volné stránky znovu nenačetly.
  useEffect(() => {
    void loadPages(selectedCollectionId);
  }, [loadPages, selectedCollectionId, selectedWorkspaceId]);

  // Odpojení stránky: rozpracovaná načtení se zahodí
  useEffect(() => {
    return () => {
      pagesLoad.cancel();
      collectionsLoad.cancel();
    };
  }, [pagesLoad, collectionsLoad]);

  // Oprávnění z detailu svazku; než se pro aktuální svazek načte, platí canEdit
  // ze seznamu svazků (ať cizí svazek ani krátce nenabízí úpravy). Kořenový
  // pohled obsahuje jen vlastní stránky.
  const readOnly = isReadOnly(
    collectionAccess,
    selectedCollectionId,
    collections.find((c) => c.id === selectedCollectionId)?.canEdit === false,
  );

  // ---- Workspace navigation ----
  const handleWorkspaceSelect = useCallback(
    (id: string): void => {
      router.push(`/workspace?workspace=${id}`);
      panelLoad.close();
      setPanelPage(null);
      setPanelResult(null);
      setPages([]);
    },
    [router, panelLoad],
  );

  // ---- Collection navigation (URL-based for browser back/forward) ----
  const fixDocumentContexts = useCallback(
    async (collectionId: string): Promise<void> => {
      setFixingContexts(true);
      setFixingContextsProgress(null);
      try {
        const res = await apiFetch(`/api/collections/${collectionId}/fix-document-contexts`, {
          method: 'POST',
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string; jobId?: string };
        // Nový job, nebo (409 job_running) už běžící oprava téhož svazku – sledovat ji
        const jobId = jobToFollow({ status: res.status, body });
        if (!jobId) {
          setError(body.error ?? t('contextFixFailed'));
          setFixingContexts(false);
          setFixingContextsProgress(null);
          return;
        }

        let errorCode: string | null = null;
        let progress: { completed: number; total: number } | null = null;
        let jobErrors: string[] = [];
        const result = await pollJob(jobId, {
          onStep: (step) => setFixingContextsProgress(step),
          onProgress: (completed, total) => (progress = { completed, total }),
          onErrorCode: (code) => (errorCode = code),
          onErrors: (errors) => (jobErrors = errors),
        });
        setFixingContexts(false);
        setFixingContextsProgress(null);
        // Zastavení kvůli kreditu: kolik je opraveno, kolik přeskočeno po pádu
        // workeru a že nové spuštění opraví vše
        const creditMessage = fixContextsCreditMessage(result, errorCode, progress, jobErrors);
        const fixMessageKey = jobOutcomeMessageKey(result, errorCode, 'text');
        if (creditMessage) setError(t(creditMessage.key, creditMessage.values));
        else if (fixMessageKey) setError(t(fixMessageKey));
        else if (result === 'error') setError(t('contextFixesFailed'));
        // Reload pages to get updated contexts – aktuálně zobrazeného svazku
        // (uživatel mohl během opravy přejít jinam)
        reloadPages();
      } catch (err) {
        setError(err instanceof Error ? err.message : t('error'));
        setFixingContexts(false);
        setFixingContextsProgress(null);
      }
    },
    [setError, reloadPages, pollJob, t],
  );

  const translateContext = useCallback(
    async (collectionId: string): Promise<void> => {
      setTranslatingContext(true);
      try {
        const res = await apiFetch(`/api/collections/${collectionId}/translate-context`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetLanguage: locale }),
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string; jobId?: string };
        // Nový job, nebo (409 job_running) už běžící překlad kontextu – sledovat ho
        const jobId = jobToFollow({ status: res.status, body });
        if (!jobId) {
          setError(body.error ?? t('contextTranslationFailed'));
          setTranslatingContext(false);
          return;
        }

        let errorCode: string | null = null;
        const result = await pollJob(jobId, { onErrorCode: (code) => (errorCode = code) });
        setTranslatingContext(false);
        const translateMessageKey = jobOutcomeMessageKey(result, errorCode, 'text');
        if (translateMessageKey) setError(t(translateMessageKey));
        else if (result === 'error') setError(t('contextTranslationFailed'));
        void loadCollections();
      } catch (err) {
        setError(err instanceof Error ? err.message : t('error'));
        setTranslatingContext(false);
      }
    },
    [locale, loadCollections, setError, pollJob, t],
  );

  const handleCollectionSelect = useCallback(
    (id: string | null): void => {
      const wsParam = selectedWorkspaceId ? `workspace=${selectedWorkspaceId}` : '';
      if (id === null) {
        router.push(wsParam ? `/workspace?${wsParam}` : '/workspace');
      } else {
        const params = wsParam ? `${wsParam}&collection=${id}` : `collection=${id}`;
        router.push(`/workspace?${params}`);
      }
      panelLoad.close();
      setPanelPage(null);
      setPanelResult(null);
    },
    [router, selectedWorkspaceId, panelLoad],
  );

  const selectedCollection =
    selectedCollectionId !== null
      ? (collections.find((c) => c.id === selectedCollectionId) ?? null)
      : null;

  // When on "all" view, detect if exactly one collection is selected in the grid
  const selectedGridCollection = useMemo(() => {
    if (selectedCollectionId !== null) return null;
    const collectionIds = new Set(collections.map((c) => c.id));
    const selectedCols = [...selected].filter((id) => collectionIds.has(id));
    if (selectedCols.length === 1) {
      return collections.find((c) => c.id === selectedCols[0]) ?? null;
    }
    return null;
  }, [selectedCollectionId, collections, selected]);
  // Přejmenovat a sdílet z kořene workspace jde jen vlastní svazek – cizí svazek
  // ze sdíleného workspace je jen pro čtení (API by vrátilo 404).
  const editableGridCollection =
    selectedGridCollection?.canEdit !== false ? selectedGridCollection : null;

  // ---- Upload ----
  const handleFilesUploaded = useCallback(
    (uploadedPages: UploadedPage[]): void => {
      const newPageItems: PageItem[] = uploadedPages.map((p) => ({
        id: p.id,
        filename: p.filename,
        imageUrl: p.imageUrl,
        // Bez náhledu grid stahoval a dekódoval plné originály (3–20 MB na kartu).
        thumbnailUrl: p.thumbnailUrl ?? null,
        status: p.status,
        order: p.order,
        collectionId: p.collectionId,
        createdAt: p.createdAt,
        document: null,
      }));
      setPages((prev) => {
        const existingIds = new Set(prev.map((p) => p.id));
        const trulyNew = newPageItems.filter((p) => !existingIds.has(p.id));
        return [...trulyNew, ...prev];
      });
      // Refresh collections count
      void loadCollections();
    },
    [loadCollections],
  );

  // ---- Hromadné úpravy stránek ----
  // PATCH s omezenou souběžností (stovky požadavků naráz by zahltily prohlížeč
  // i rate limit); chyby se sečtou, ohlásí a seznam se načte znovu ze serveru.
  const patchPages = useCallback(
    async (patches: { id: string; body: Record<string, unknown> }[]): Promise<void> => {
      if (patches.length === 0) return;
      const results = await mapWithConcurrency(patches, BULK_CONCURRENCY, (patch) =>
        apiFetchOk(`/api/pages/${patch.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch.body),
        }),
      );
      const failed = countRejected(results);
      if (failed > 0) {
        setError(t('bulkUpdateFailed', { failed, total: patches.length }));
        // Vrátit optimistickou úpravu – jeden reload, ne jeden za každou chybu
        reloadPages();
      }
    },
    [setError, t, reloadPages],
  );

  // ---- Blank detection & toggle ----
  const handleToggleBlank = useCallback(
    async (pageIds: string[], blank: boolean): Promise<void> => {
      if (pageIds.length === 0) return;
      const newStatus = blank ? 'blank' : 'pending';
      const ids = new Set(pageIds);
      setPages((prev) => prev.map((p) => (ids.has(p.id) ? { ...p, status: newStatus } : p)));
      await patchPages(pageIds.map((id) => ({ id, body: { status: newStatus } })));
    },
    [patchPages],
  );

  const handleDetectBlank = useCallback(async (): Promise<void> => {
    const pendingPages = pagesRef.current.filter((p) => p.status === 'pending');
    if (pendingPages.length === 0) return;

    setDetectingBlank(true);
    const blankIds = new Set<string>();
    try {
      // Po dávkách – server bere nejvýš DETECT_BLANK_CHUNK stránek na požadavek
      for (let i = 0; i < pendingPages.length; i += DETECT_BLANK_CHUNK) {
        const chunk = pendingPages.slice(i, i + DETECT_BLANK_CHUNK);
        const res = await apiFetch('/api/pages/detect-blank', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pageIds: chunk.map((p) => p.id) }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? t('blankDetectionFailed'));
        }
        const data = (await res.json()) as {
          results: { pageId: string; blank: boolean }[];
        };
        for (const r of data.results) if (r.blank) blankIds.add(r.pageId);
      }
    } catch (err) {
      // Selhání nesmí vypadat jako „žádná prázdná stránka nenalezena“
      setError(err instanceof Error && err.message ? err.message : t('blankDetectionFailed'));
    } finally {
      // I po chybě pozdější dávky: dřívější dávky server už uložil
      if (blankIds.size > 0) {
        // Jen stránky, které mezitím nezměnily stav (např. se nezačaly zpracovávat)
        setPages((prev) =>
          prev.map((p) =>
            blankIds.has(p.id) && p.status === 'pending' ? { ...p, status: 'blank' } : p,
          ),
        );
      }
      setDetectingBlank(false);
    }
  }, [setError, t]);

  // ---- Generate context from selected pages ----
  const handleGenerateContext = useCallback(async (): Promise<void> => {
    if (!selectedCollectionId) return;
    const donePageIds = pagesRef.current
      .filter((p) => p.status === 'done' && selectedRef.current.has(p.id))
      .map((p) => p.id);
    if (donePageIds.length === 0) return;

    setGeneratingContext(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/collections/${selectedCollectionId}/generate-context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageIds: donePageIds }),
      });
      let data: { jobId?: string; error?: string };
      try {
        data = (await res.json()) as { jobId?: string; error?: string };
      } catch {
        throw new Error(`Server returned ${res.status}`);
      }
      // Nový job, nebo (409 job_running) už běžící generování kontextu – sledovat ho
      const jobId = jobToFollow({ status: res.status, body: data });
      if (!jobId) throw new Error(data.error ?? t('generationFailed'));

      let errorCode: string | null = null;
      const result = await pollJob(jobId, { onErrorCode: (code) => (errorCode = code) });
      setGeneratingContext(false);
      if (result === 'completed') {
        // Reload collection to get updated context and metadata
        void loadCollections();
      }
      const generateMessageKey = jobOutcomeMessageKey(result, errorCode, 'text');
      if (generateMessageKey) setError(t(generateMessageKey));
      else if (result === 'error') setError(t('generationFailed'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('error'));
      setGeneratingContext(false);
    }
  }, [selectedCollectionId, setError, loadCollections, pollJob, t]);

  // ---- Rename collection ----
  const handleRenameCollection = useCallback(async (): Promise<void> => {
    // Determine which collection to rename: the one navigated into, or the one selected in grid
    const colId = selectedCollectionId ?? editableGridCollection?.id;
    if (!colId) return;
    const col = collections.find((c) => c.id === colId);
    if (!col || col.canEdit === false) return;

    // Use the title from metadata if available, otherwise the current name
    const currentName = col.title ?? col.name;
    const newName = window.prompt(t('renameCollectionPrompt'), currentName);
    if (!newName || newName.trim() === '' || newName.trim() === currentName) return;

    try {
      await apiFetchOk(`/api/collections/${colId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newName.trim() }),
      });
      setCollections((prev) =>
        prev.map((c) => (c.id === colId ? { ...c, name: newName.trim() } : c)),
      );
    } catch (err) {
      // Neprovedené přejmenování se nesmí tvářit jako úspěšné.
      setError(err instanceof Error ? err.message : t('error'));
    }
  }, [selectedCollectionId, editableGridCollection, collections, setError, t]);

  // ---- Search toggle ----
  const handleSearchToggle = useCallback(() => {
    setIsSearchOpen((prev) => {
      if (prev) {
        setSearchQuery('');
        setSearchResults(null);
      }
      return !prev;
    });
  }, []);

  // Hledání z panelu stránky – tentýž výraz jako v liště; psaní do prázdného pole
  // hledání zapne (lišta nad mřížkou se otevře s ním).
  const handleSearchQueryChange = useCallback((query: string) => {
    setSearchQuery(query);
    if (query) setIsSearchOpen(true);
  }, []);

  const handleSearchClear = useCallback(() => {
    setIsSearchOpen(false);
    setSearchQuery('');
    setSearchResults(null);
  }, []);

  // Uložený přepis/překlad mění počty shod – při aktivním hledání ho zopakovat
  const handleTextSaved = useCallback(() => {
    if (currentSearchKey !== null) setSearchRevision((r) => r + 1);
  }, [currentSearchKey]);

  // Otevřený dialog: klávesové zkratky workspace (Delete, Ctrl+A, šipky, Enter,
  // Ctrl+F) se pod ním nesmí provádět.
  const dialogOpen =
    uploadOpen ||
    contextDialogOpen ||
    shareTarget !== null ||
    createCollectionDialogOpen ||
    createWorkspaceDialogOpen ||
    joinWorkspaceDialogOpen ||
    manageWorkspaceId !== null;

  // Ctrl+F shortcut to open search
  useEffect(() => {
    const handleCtrlF = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'f' && !panelPage && !dialogOpen) {
        e.preventDefault();
        setIsSearchOpen(true);
      }
    };
    document.addEventListener('keydown', handleCtrlF);
    return () => document.removeEventListener('keydown', handleCtrlF);
  }, [panelPage, dialogOpen]);

  // ---- Move pages (drag & drop) ----
  const handleMovePages = useCallback(
    async (pageIds: string[], targetCollectionId: string | null): Promise<void> => {
      // Optimistically remove moved pages from current view
      const moved = new Set(pageIds);
      setPages((prev) => prev.filter((p) => !moved.has(p.id)));

      await patchPages(pageIds.map((id) => ({ id, body: { collectionId: targetCollectionId } })));

      // Refresh collection counts
      void loadCollections();
    },
    [loadCollections, patchPages],
  );

  // ---- Reorder pages via DnD ----
  // PATCH jen stránkám, kterým se pořadí opravdu změnilo
  const applyPageOrder = useCallback(
    async (ordered: PageItem[]): Promise<void> => {
      const changed = changedOrders(ordered);
      setPages(ordered.map((p, i) => (p.order === i ? p : { ...p, order: i })));
      await patchPages(changed.map((c) => ({ id: c.id, body: { order: c.order } })));
    },
    [patchPages],
  );

  const handleReorderPages = useCallback(
    async (
      draggedIds: string[],
      targetPageId: string,
      position: 'before' | 'after',
    ): Promise<void> => {
      const reordered = reorderPages(pagesRef.current, draggedIds, targetPageId, position);
      if (reordered) await applyPageOrder(reordered);
    },
    [applyPageOrder],
  );

  const handleSortByName = useCallback(async (): Promise<void> => {
    const sorted = [...pagesRef.current].sort((a, b) =>
      pageName(a).localeCompare(pageName(b), locale, {
        numeric: true,
        sensitivity: 'accent',
      }),
    );
    await applyPageOrder(sorted);
  }, [applyPageOrder, locale]);

  // ---- Update URL with page parameter ----  // ---- Update URL with page parameter ----
  const setPageInUrl = useCallback((pageId: string | null): void => {
    const params = new URLSearchParams(window.location.search);
    if (pageId) {
      params.set('page', pageId);
    } else {
      params.delete('page');
    }
    window.history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`);
  }, []);

  // ---- Delete ----
  // Zpracované stránky se archivují, nezpracované mažou natvrdo. Dostává
  // explicitní ID (kontextové menu, řádek seznamu, výběr) – ID svazků ignoruje.
  // Víc stránek nebo mazání natvrdo si nejdřív vyžádá potvrzení.
  const handleDeletePages = useCallback(
    async (ids: readonly string[]): Promise<void> => {
      const plan = planDelete(pagesRef.current, ids);
      const total = plan.pages.length;
      if (total === 0) return;
      if (plan.needsConfirm) {
        const lines = [t('confirmDeletePages', { count: total })];
        if (plan.hardCount > 0) lines.push(t('confirmDeletePagesHard', { count: plan.hardCount }));
        if (!window.confirm(lines.join('\n\n'))) return;
      }

      const results = await mapWithConcurrency(plan.pages, BULK_CONCURRENCY, (page) =>
        isHardDelete(page)
          ? apiFetchOk(`/api/pages/${page.id}`, { method: 'DELETE' })
          : apiFetchOk(`/api/pages/${page.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: 'archived' }),
            }),
      );

      const deleted = new Set<string>();
      let firstError: unknown = null;
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') deleted.add(plan.pages[index]!.id);
        else firstError ??= result.reason;
      });

      if (deleted.size > 0) {
        setPages((prev) => prev.filter((p) => !deleted.has(p.id)));
        setSelected((prev) => {
          if (![...prev].some((id) => deleted.has(id))) return prev;
          return new Set([...prev].filter((id) => !deleted.has(id)));
        });
        for (const id of deleted) {
          if (panelLoad.isOpen(id)) {
            panelLoad.close();
            setPanelPage(null);
            setPanelResult(null);
            setPanelLoading(false);
            setPageInUrl(null);
          }
        }
      }
      // Nesmazané stránky zůstanou v seznamu – uživatel musí vidět, že smazání neproběhlo.
      const failed = total - deleted.size;
      if (failed > 0) {
        setError(
          total === 1 && firstError instanceof Error
            ? firstError.message
            : t('deleteFailedCount', { failed, total }),
        );
      }
    },
    [t, setError, setSelected, panelLoad, setPageInUrl],
  );

  const handleDeleteSelected = useCallback(
    (): Promise<void> => handleDeletePages(Array.from(selectedRef.current)),
    [handleDeletePages],
  );

  // Naposledy otevřená stránka (kliknutím i obnovou z URL)
  const restoredPageRef = useRef<string | null>(null);

  // ---- Page double-click (open panel for any status) ----
  // Všechny cesty otevření (dvojklik, předchozí/další, klávesnice, obnova z URL)
  // vedou sem. Odpověď staršího otevření (A → B → C, GET pro B doběhne po C) se
  // zahodí a její načtení se přeruší – panel nesmí ukázat B pod stránkou C.
  const handlePageDoubleClick = useCallback(
    async (page: PageItem): Promise<void> => {
      const load = panelLoad.begin(page.id);
      // Stránka je otevřená – obnova z URL (?page=) ji nemá načítat podruhé
      // (setPageInUrl níže změní URL a efekt obnovy by jinak spustil druhé načtení)
      restoredPageRef.current = page.id;
      setPanelPage(page);
      setPanelResult(null);
      setError(null);
      setPageInUrl(page.id);
      setPanelLoading(Boolean(page.document));

      if (page.document) {
        try {
          const res = await apiFetch(`/api/documents/${page.document.id}`, {
            signal: load.signal,
          });
          if (!load.isCurrent()) return;
          if (!res.ok) throw new Error(t('failedToLoadDocument'));
          const doc = (await res.json()) as DocApiResponse;
          if (!load.isCurrent()) return;
          setPanelAccess({ id: page.id, canEdit: readCanEdit(doc) });
          setPanelResult(mapDocToResult(doc, page, locale, true));
        } catch (err) {
          if (!load.isCurrent()) return;
          setError(err instanceof Error ? err.message : t('error'));
        } finally {
          if (load.isCurrent()) setPanelLoading(false);
        }
      } else {
        // Fetch full page data for metadata (width, height, etc.)
        try {
          const res = await apiFetch(`/api/pages/${page.id}`, { signal: load.signal });
          if (res.ok) {
            const fullPage = (await res.json()) as PageItem & {
              width?: number;
              height?: number;
              fileSize?: number;
              errorMessage?: string;
            };
            if (!load.isCurrent()) return;
            setPanelAccess({ id: page.id, canEdit: readCanEdit(fullPage) });
            setPanelPage(fullPage);
          }
        } catch {
          // use what we have
        }
      }
    },
    [setError, setPageInUrl, panelLoad, t, locale],
  );
  const openPage = useCallback(
    (page: PageItem): void => {
      void handlePageDoubleClick(page);
    },
    [handlePageDoubleClick],
  );

  // ---- Restore panel from URL ?page=ID on initial load ----
  const pageIdFromUrl = searchParams.get('page');
  useEffect(() => {
    if (!pageIdFromUrl || loadingPages || pages.length === 0) return;
    if (restoredPageRef.current === pageIdFromUrl) return; // already restored
    const page = pages.find((p) => p.id === pageIdFromUrl);
    if (page) {
      restoredPageRef.current = pageIdFromUrl;
      void handlePageDoubleClick(page);
    }
  }, [pageIdFromUrl, pages, loadingPages, handlePageDoubleClick]);

  // ---- Keyboard shortcuts hook ----
  const { focusedItemId, setColumnsCount } = useWorkspaceKeyboard({
    allItemIds,
    collections,
    pages,
    selected,
    handleSelectAll,
    handleDeselectAll,
    selectRange,
    setSelected,
    setAnchor,
    lastClickedId,
    onCollectionSelect: (id: string) => handleCollectionSelect(id),
    onPageOpen: (page: PageItem) => {
      void handlePageDoubleClick(page);
    },
    onDeleteSelected: () => {
      if (!readOnly) void handleDeleteSelected();
    },
    isPanelOpen: panelPage !== null,
    disabled: dialogOpen,
  });

  // Otevřený dokument: canEdit z jeho detailu, do načtení podle svazku.
  const panelReadOnly = isReadOnly(panelAccess, panelPage?.id, readOnly);
  const panelRegenerating = regeneratingPageId !== null && regeneratingPageId === panelPage?.id;

  // ---- Regenerate document ----
  const handleRegenerate = useCallback(
    async (pageId: string): Promise<void> => {
      // Panel se obnoví jen tehdy, když pořád ukazuje regenerovanou stránku –
      // uživatel mohl během regenerace přejít jinam (seznam stránek se obnoví vždy).
      const reloadPanel = async (): Promise<PageItem | null> => {
        const pageRes = await apiFetch(`/api/pages/${pageId}`);
        if (!pageRes.ok) return null;
        const updatedPage = (await pageRes.json()) as PageItem;
        setPages((prev) => prev.map((p) => (p.id === pageId ? updatedPage : p)));
        if (!panelLoad.isOpen(pageId)) return updatedPage;
        setPanelPage(updatedPage);
        if (updatedPage.document) {
          const docRes = await apiFetch(`/api/documents/${updatedPage.document.id}`);
          if (docRes.ok) {
            const doc = (await docRes.json()) as DocApiResponse;
            if (panelLoad.isOpen(pageId)) {
              setPanelResult(mapDocToResult(doc, updatedPage, locale, false));
            }
          }
        }
        return updatedPage;
      };

      // Krok a průběh jen od regenerace, která je pořád ta poslední spuštěná
      const isActive = (): boolean => regeneratingPageIdRef.current === pageId;
      const setStep = (step: string): void => {
        if (isActive()) setRegenerateStep(step);
      };
      const setProgress = (completed: number, total: number): void => {
        if (isActive() && total > 0) setRegenerateProgress(Math.round((completed / total) * 100));
      };

      regeneratingPageIdRef.current = pageId;
      setRegeneratingPageId(pageId);
      setRegenerateStep(t('preparingRetranslation'));
      setRegenerateProgress(0);
      if (panelLoad.isOpen(pageId)) setPanelResult(null);
      try {
        const page = pagesRef.current.find((p) => p.id === pageId);
        // Oprava parsování z uloženého výstupu má smysl jen u rozbitého dokumentu
        // (chyba stránky nebo prázdný přepis). U zdravého dokumentu by jen vrátila
        // původní výstup modelu přes ruční úpravy a nový OCR by se nikdy nespustil.
        let needsReparse = page?.status === 'error';

        // Document exists but missing translation for current locale → retranslate only
        if (page?.document) {
          const docRes = await apiFetch(`/api/documents/${page.document.id}`);
          if (docRes.ok) {
            const doc = (await docRes.json()) as DocApiResponse;
            if (!doc.transcription) needsReparse = true;
            const hasLocaleTranslation = doc.translations.some((tr) => tr.language === locale);
            if (!hasLocaleTranslation && doc.transcription) {
              setStep(t('callingModel'));
              const retransRes = await apiFetch(`/api/documents/${page.document.id}/retranslate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ language: locale }),
              });
              if (!retransRes.ok) {
                const errData = (await retransRes.json()) as { error?: string };
                throw new Error(errData.error ?? `HTTP ${retransRes.status}`);
              }
              const { jobId } = (await retransRes.json()) as { jobId: string };
              let errorCode: string | null = null;
              const outcome = await pollJob(jobId, {
                onStep: setStep,
                onProgress: setProgress,
                onErrorCode: (code) => (errorCode = code),
              });
              // Reload page and document with new translation
              await reloadPanel();
              // Selhaný job (chyba modelu, DB) nesmí skončit potichu – uživatel
              // musí vidět, že překlad nevznikl.
              const retranslateMessageKey = jobOutcomeMessageKey(outcome, errorCode, 'text');
              if (retranslateMessageKey) setError(t(retranslateMessageKey));
              else if (outcome !== 'completed') setError(t('regenerationFailed'));
              return;
            }
          }
        }

        if (page?.document && needsReparse) {
          // Try re-parsing from stored rawResponse first (free, no API call)
          setStep(t('tryingToFixParsing'));
          const reparseRes = await apiFetch(`/api/documents/${page.document.id}/reparse`, {
            method: 'POST',
          });
          if (reparseRes.ok) {
            // Re-parse succeeded — reload document
            await reloadPanel();
            return; // Done — no API call needed
          }
          // Re-parse failed — fall through to full regeneration. Dokument se NEmaže:
          // worker ho s `regenerate: true` přepíše na místě a předchozí obsah uloží
          // jako verze. (Dřív se tu volal DELETE, který kaskádou smazal i historii
          // verzí, a když /process vrátil 402/409, uživatel přišel o vše.)
          console.log('[Regenerate] Re-parse failed, falling back to full regeneration');
        }
        // Process again via worker job
        setStep(t('callingModel'));
        const response = await apiFetch('/api/pages/process', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pageIds: [pageId],
            language: locale,
            regenerate: Boolean(page?.document),
          }),
        });
        if (!response.ok) {
          const errData = (await response.json()) as { error?: string };
          throw new Error(errData.error ?? `HTTP ${response.status}`);
        }
        const { jobId } = (await response.json()) as { jobId: string };

        let errorCode: string | null = null;
        const outcome = await pollJob(jobId, {
          onStep: setStep,
          onProgress: setProgress,
          onErrorCode: (code) => (errorCode = code),
        });

        // Reload the document after job completes
        const updatedPage = await reloadPanel();
        // Neúspěšná regenerace nechá původní dokument a zapíše errorMessage –
        // uživatel musí vidět, že se nic nezměnilo. Nedostatek kreditu (i kredit
        // blokovaný jiným zpracováním) má vlastní lokalizovanou hlášku.
        const creditKey = jobOutcomeMessageKey(outcome, errorCode, 'ocr');
        if (creditKey) {
          setError(t(creditKey));
        } else if (outcome !== 'completed' || updatedPage?.errorMessage) {
          setError(updatedPage?.errorMessage ?? t('regenerationFailed'));
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : t('regenerationFailed'));
        // Panel se na začátku vyprázdnil – vrátit původní dokument (nic se nesmazalo).
        await reloadPanel().catch(() => undefined);
      } finally {
        // Mezitím spuštěná regenerace jiné stránky si svůj stav nechá
        if (isActive()) {
          regeneratingPageIdRef.current = null;
          setRegeneratingPageId(null);
          setRegenerateStep(undefined);
          setRegenerateProgress(undefined);
        }
      }
    },
    [setError, pollJob, panelLoad, t, locale],
  );

  // ---- Derived values ----
  const pendingSelectedCount = useMemo(() => {
    // In root view, pages of a selected collection are NOT in `pages` array.
    // Use processableCount as estimate so the button is enabled. Cizí svazky se
    // nezpracují (useProcessingJob je přeskočí), takže se nepočítají.
    let count = 0;
    for (const col of collections) {
      if (col.canEdit !== false && selected.has(col.id)) count += col.processableCount;
    }
    for (const p of pages) {
      if (isProcessable(p) && selected.has(p.id)) count++;
    }
    return count;
  }, [selected, collections, pages]);
  const doneCount = useMemo(() => pages.filter((p) => p.status === 'done').length, [pages]);
  const doneSelectedCount = useMemo(
    () => pages.filter((p) => p.status === 'done' && selected.has(p.id)).length,
    [selected, pages],
  );

  // ---- Stabilní handlery pro lištu, mřížku a seznam ----
  // (inline lambdy by při každém renderu měnily props memoizovaných karet)
  const openUpload = useCallback((): void => setUploadOpen(true), []);
  const processSelected = useCallback((): void => {
    void handleProcessSelected();
  }, [handleProcessSelected]);
  const processPages = useCallback(
    (ids: string[]): void => {
      void handleProcessPages(ids);
    },
    [handleProcessPages],
  );
  const deleteSelected = useCallback((): void => {
    void handleDeleteSelected();
  }, [handleDeleteSelected]);
  const deletePages = useCallback(
    (ids: string[]): void => {
      void handleDeletePages(ids);
    },
    [handleDeletePages],
  );
  const deletePage = useCallback(
    (id: string): void => {
      void handleDeletePages([id]);
    },
    [handleDeletePages],
  );
  const movePages = useCallback(
    (ids: string[], targetCollectionId: string): void => {
      void handleMovePages(ids, targetCollectionId);
    },
    [handleMovePages],
  );
  const reorder = useCallback(
    (ids: string[], targetPageId: string, position: 'before' | 'after'): void => {
      void handleReorderPages(ids, targetPageId, position);
    },
    [handleReorderPages],
  );
  const toggleBlank = useCallback(
    (ids: string[], blank: boolean): void => {
      void handleToggleBlank(ids, blank);
    },
    [handleToggleBlank],
  );
  const sortByName = useCallback((): void => {
    void handleSortByName();
  }, [handleSortByName]);
  const toggleSelect = useCallback(
    (id: string): void =>
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [setSelected],
  );

  // Pozice otevřené stránky v seznamu (předchozí/další v panelu)
  const panelPageIndex = useMemo(
    () => (panelPage ? pages.findIndex((p) => p.id === panelPage.id) : -1),
    [pages, panelPage],
  );

  // Drag-and-drop on content area to open upload  // Drag-and-drop on content area to open upload
  const handleContentDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>): void => {
      e.preventDefault();
      setContentDragOver(false);
      if (!readOnly && e.dataTransfer.files.length > 0) {
        setUploadOpen(true);
      }
    },
    [readOnly],
  );

  // ---- Share item ----
  const handleShareItem = useCallback(
    (id: string, type: 'collection' | 'page'): void => {
      if (type === 'collection') {
        const col = collections.find((c) => c.id === id);
        if (!col) return;
        setShareTarget({
          id,
          type,
          name: col.name,
          isPublic: col.isPublic ?? false,
          slug: col.slug ?? null,
        });
      } else {
        const page = pages.find((p) => p.id === id);
        if (!page) return;
        setShareTarget({
          id,
          type,
          name: page.displayName ?? page.filename,
          isPublic: page.isPublic ?? false,
          slug: page.slug ?? null,
        });
      }
    },
    [collections, pages],
  );

  const handleShareUpdate = useCallback(
    (isPublic: boolean, slug: string | null): void => {
      if (!shareTarget) return;
      if (shareTarget.type === 'collection') {
        setCollections((prev) =>
          prev.map((c) => (c.id === shareTarget.id ? { ...c, isPublic, slug } : c)),
        );
      } else {
        setPages((prev) =>
          prev.map((p) => (p.id === shareTarget.id ? { ...p, isPublic, slug } : p)),
        );
      }
      setShareTarget((prev) => (prev ? { ...prev, isPublic, slug } : null));
    },
    [shareTarget],
  );

  // Mřížka: poslední platné výsledky, dokud nedorazí nové (při psaní nebliká);
  // po chybě hledání nic
  const searchMatchIds = gridSearchResults(searchResults, currentSearchKey);
  const activeSearchResults = activeSearch?.results ?? null;

  // Listování mezi stránkami se shodou v panelu – jen nad výsledky aktuálního
  // výrazu, v pořadí mřížky, jen mezi zobrazenými stránkami (stejně jako
  // předchozí/další stránka)
  const panelSearchNavigation = useMemo(
    () => getSearchNavigation(pages, panelPage?.id ?? null, activeSearchResults),
    [pages, panelPage?.id, activeSearchResults],
  );
  const openPanelPageById = useCallback(
    (pageId: string | null): void => {
      const page = pageId ? pages.find((p) => p.id === pageId) : undefined;
      if (page) void handlePageDoubleClick(page);
    },
    [pages, handlePageDoubleClick],
  );

  // At root level, compute which collections have matching pages
  const searchMatchCollectionIds = useMemo(() => {
    if (!searchMatchIds || selectedCollectionId) return null;
    const collectionMatches = new Map<string, number>();
    for (const [, result] of searchMatchIds) {
      if (result.collectionId) {
        collectionMatches.set(
          result.collectionId,
          (collectionMatches.get(result.collectionId) ?? 0) + result.matches,
        );
      }
    }
    return collectionMatches;
  }, [searchMatchIds, selectedCollectionId]);

  return (
    <AppShell
      workspaces={workspaces}
      selectedWorkspaceId={selectedWorkspaceId}
      onWorkspaceSelect={handleWorkspaceSelect}
      onCreateWorkspace={() => setCreateWorkspaceDialogOpen(true)}
      onJoinWorkspace={() => setJoinWorkspaceDialogOpen(true)}
      onManageWorkspace={setManageWorkspaceId}
      loadingWorkspaces={loadingWorkspaces}
    >
      {/* Toolbar */}
      <Toolbar
        totalCount={pages.length}
        doneCount={doneCount}
        selectedCount={selected.size}
        pendingSelectedCount={pendingSelectedCount}
        isProcessing={isProcessing}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        onImportClick={openUpload}
        onProcessSelected={processSelected}
        onDeleteSelected={deleteSelected}
        onCreateCollection={() => setCreateCollectionDialogOpen(true)}
        readOnly={readOnly}
        onSortByName={selectedCollectionId && !readOnly ? sortByName : undefined}
        onEditContext={readOnly ? undefined : () => setContextDialogOpen(true)}
        hasCollection={selectedCollectionId !== null}
        processingStep={processingStep}
        processingProgress={processingProgress}
        onCancelProcessing={isProcessing ? handleCancelProcessing : undefined}
        onDetectBlank={readOnly ? undefined : () => void handleDetectBlank()}
        detectingBlank={detectingBlank}
        onShareCollection={
          readOnly
            ? undefined
            : selectedCollectionId
              ? () => handleShareItem(selectedCollectionId, 'collection')
              : editableGridCollection
                ? () => handleShareItem(editableGridCollection.id, 'collection')
                : undefined
        }
        isCollectionPublic={
          selectedCollectionId
            ? (collections.find((c) => c.id === selectedCollectionId)?.isPublic ?? false)
            : (selectedGridCollection?.isPublic ?? false)
        }
        onGenerateContext={
          selectedCollectionId && !readOnly ? () => void handleGenerateContext() : undefined
        }
        generatingContext={generatingContext}
        doneSelectedCount={doneSelectedCount}
        onRenameCollection={
          !readOnly && (selectedCollectionId ?? editableGridCollection)
            ? () => void handleRenameCollection()
            : undefined
        }
        isSearchOpen={isSearchOpen}
        onSearchToggle={handleSearchToggle}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        searchResultCount={
          activeSearch && !activeSearch.failed ? activeSearch.results.size : undefined
        }
        searchTruncated={activeSearch?.truncated ?? false}
        searchFailed={activeSearch?.failed ?? false}
        // Hledání zapnuté psaním v panelu stránky nesmí panelu ukrást fokus
        searchAutoFocus={panelPage === null}
      />

      {/* Cizí svazek (sdílený workspace, veřejný obsah) – jen pro čtení */}
      {readOnly && (
        <div className="mx-4 mt-3 flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
          <svg
            className="h-3.5 w-3.5 shrink-0 text-slate-400"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M16.5 10.5V6.75a4.5 4.5 0 1 0-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-6.75a2.25 2.25 0 0 0-2.25-2.25H6.75a2.25 2.25 0 0 0-2.25 2.25v6.75a2.25 2.25 0 0 0 2.25 2.25Z"
            />
          </svg>
          {t('readOnlyCollection')}
        </div>
      )}

      {/* Generating context banner */}
      {generatingContext && (
        <div className="mx-4 mt-3 overflow-hidden rounded-lg border border-blue-200 bg-blue-50">
          <div className="flex items-center gap-2 px-4 py-2.5 text-sm text-blue-700">
            <svg className="h-4 w-4 shrink-0 animate-spin" fill="none" viewBox="0 0 24 24">
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
            <span>{t('generatingContextFromSelected')}</span>
          </div>
          <div className="h-1 bg-blue-200">
            <div
              className="h-full w-2/5 rounded-full bg-blue-600"
              style={{ animation: 'indeterminate 1.5s ease-in-out infinite' }}
            />
          </div>
        </div>
      )}

      {/* Error banner */}
      {error && (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700"
        >
          <strong className="font-semibold">{t('errorPrefix')} </strong>
          {error}
          <button onClick={() => setError(null)} className="ml-3 text-red-400 hover:text-red-600">
            x
          </button>
        </div>
      )}

      {/* Interrupted processing banner removed — Inngest handles recovery via DB-based jobs */}

      {/* Content area */}
      <div
        ref={contentAreaRef}
        className={[
          'relative flex-1 overflow-y-auto transition-colors',
          contentDragOver ? 'bg-blue-50 ring-2 ring-inset ring-blue-400' : '',
        ].join(' ')}
        onDragOver={(e) => {
          e.preventDefault();
          // Only show upload overlay for OS file drags, not internal page-card drags
          const isPageDrag = e.dataTransfer.types.includes('application/x-page-ids');
          if (!isPageDrag && !readOnly) setContentDragOver(true);
        }}
        onDragLeave={() => setContentDragOver(false)}
        onDrop={handleContentDrop}
      >
        {/* Název svazku se šipkou zpět na přehled svazků workspace (o úroveň výš) */}
        {selectedCollection && (
          <div className="mx-4 mt-3 flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleCollectionSelect(null)}
              aria-label={t('backToCollections')}
              title={t('backToCollections')}
              className="shrink-0 rounded-md p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:ring-1 focus-visible:ring-blue-400"
            >
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M10.5 19.5 3 12m0 0 7.5-7.5M3 12h18"
                />
              </svg>
            </button>
            <h1
              className="truncate text-lg font-semibold text-slate-800"
              title={selectedCollection.name}
            >
              {selectedCollection.name}
            </h1>
          </div>
        )}

        {/* Collection info cards: structured data + context + metadata (3-column) */}
        {selectedCollection && (
          <div className="mx-4 mt-2 grid gap-3 lg:grid-cols-3">
            {/* Strukturovaná data — 1/3 */}
            <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
              <details>
                <summary className="cursor-pointer px-4 py-2 text-xs font-semibold text-slate-500 hover:bg-slate-50">
                  {t('structuredData')}
                </summary>
                <div className="border-t border-slate-100 px-4 py-3">
                  <CollectionMetadataEditor
                    key={selectedCollection.id}
                    collectionId={selectedCollection.id}
                    metadata={{
                      title: selectedCollection.title,
                      author: selectedCollection.author,
                      yearFrom: selectedCollection.yearFrom,
                      yearTo: selectedCollection.yearTo,
                      librarySignature: selectedCollection.librarySignature,
                      abstract: selectedCollection.abstract,
                    }}
                    hasContext={!!selectedCollection.context}
                    onSaved={() => void loadCollections()}
                    readOnly={readOnly}
                  />
                </div>
              </details>
            </div>

            {/* Kontext díla — 1/3 */}
            {selectedCollection.context &&
            ((selectedCollection.contextLanguage ?? 'cs') === locale || readOnly) ? (
              <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
                <details>
                  <summary className="cursor-pointer px-4 py-2 text-xs font-semibold text-slate-500 hover:bg-slate-50">
                    {t('collectionContextTitle', { name: selectedCollection.name })}
                  </summary>
                  <div className="border-t border-slate-100 px-4 py-3 prose prose-sm prose-stone max-w-none">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={SAFE_MARKDOWN_COMPONENTS}
                    >
                      {selectedCollection.context}
                    </ReactMarkdown>
                  </div>
                  {!readOnly && (
                    <div className="border-t border-slate-100 px-4 py-2.5">
                      <button
                        onClick={() => void fixDocumentContexts(selectedCollection.id)}
                        disabled={fixingContexts}
                        className="flex items-center gap-1.5 rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-700 disabled:opacity-50"
                      >
                        {fixingContexts ? (
                          <>
                            <svg
                              className="h-3.5 w-3.5 animate-spin"
                              fill="none"
                              viewBox="0 0 24 24"
                            >
                              <circle
                                className="opacity-25"
                                cx="12"
                                cy="12"
                                r="10"
                                stroke="currentColor"
                                strokeWidth="4"
                              />
                              <path
                                className="opacity-75"
                                fill="currentColor"
                                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                              />
                            </svg>
                            {fixingContextsProgress ?? t('fixing')}
                          </>
                        ) : (
                          <>
                            <svg
                              className="h-3.5 w-3.5"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              strokeWidth={2}
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182"
                              />
                            </svg>
                            {t('fixContextFromCollection')}
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </details>
              </div>
            ) : selectedCollection.context &&
              (selectedCollection.contextLanguage ?? 'cs') !== locale ? (
              <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
                <details>
                  <summary className="cursor-pointer px-4 py-2 text-xs font-semibold text-slate-500 hover:bg-slate-50">
                    {t('collectionContextTitle', { name: selectedCollection.name })}
                  </summary>
                  <div className="border-t border-slate-100 px-4 py-3">
                    <button
                      onClick={() => void translateContext(selectedCollection.id)}
                      disabled={translatingContext}
                      className="flex items-center gap-1.5 rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-700 disabled:opacity-50"
                    >
                      {translatingContext ? (
                        <>
                          <svg className="h-3.5 w-3.5 animate-spin" fill="none" viewBox="0 0 24 24">
                            <circle
                              className="opacity-25"
                              cx="12"
                              cy="12"
                              r="10"
                              stroke="currentColor"
                              strokeWidth="4"
                            />
                            <path
                              className="opacity-75"
                              fill="currentColor"
                              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                            />
                          </svg>
                          {t('translatingContext')}
                        </>
                      ) : (
                        t('translateContext')
                      )}
                    </button>
                  </div>
                </details>
              </div>
            ) : (
              <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
                <details>
                  <summary className="cursor-pointer px-4 py-2 text-xs font-semibold text-slate-500 hover:bg-slate-50">
                    {t('collectionContextTitle', { name: selectedCollection.name })}
                  </summary>
                  <div className="border-t border-slate-100 px-4 py-3 text-sm text-slate-400">
                    {t('contextNotSet')}
                  </div>
                </details>
              </div>
            )}

            {/* Metadata card — 1/3 */}
            <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
              <details>
                <summary className="cursor-pointer px-4 py-2 text-xs font-semibold text-slate-500 hover:bg-slate-50">
                  {t('collectionMetadata')}
                </summary>
                <div className="border-t border-slate-100 px-4 py-3 space-y-3">
                  {/* Status counts */}
                  <div>
                    <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                      {t('pageStatus')}
                    </h4>
                    <div className="space-y-1 text-sm">
                      <div className="flex justify-between">
                        <span className="text-slate-500">{t('total')}</span>
                        <span className="font-medium text-slate-700">
                          {selectedCollection._count.pages}
                        </span>
                      </div>
                      {selectedCollection.stats?.done > 0 && (
                        <div className="flex justify-between">
                          <span className="text-green-600">{t('done')}</span>
                          <span className="font-medium text-green-700">
                            {selectedCollection.stats?.done}
                          </span>
                        </div>
                      )}
                      {selectedCollection.stats?.pending > 0 && (
                        <div className="flex justify-between">
                          <span className="text-slate-500">{t('pending')}</span>
                          <span className="font-medium text-slate-700">
                            {selectedCollection.stats?.pending}
                          </span>
                        </div>
                      )}
                      {selectedCollection.stats?.error > 0 && (
                        <div className="flex justify-between">
                          <span className="text-red-600">{t('error')}</span>
                          <span className="font-medium text-red-700">
                            {selectedCollection.stats?.error}
                          </span>
                        </div>
                      )}
                      {selectedCollection.stats?.blank > 0 && (
                        <div className="flex justify-between">
                          <span className="text-slate-400">{t('blank')}</span>
                          <span className="font-medium text-slate-500">
                            {selectedCollection.stats?.blank}
                          </span>
                        </div>
                      )}
                    </div>
                    {/* Status bar */}
                    {selectedCollection._count.pages > 0 && (
                      <div className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-slate-100">
                        {selectedCollection.stats?.done > 0 && (
                          <div
                            className="bg-green-500"
                            style={{
                              width: `${(selectedCollection.stats?.done / selectedCollection._count.pages) * 100}%`,
                            }}
                          />
                        )}
                        {selectedCollection.stats?.error > 0 && (
                          <div
                            className="bg-red-400"
                            style={{
                              width: `${(selectedCollection.stats?.error / selectedCollection._count.pages) * 100}%`,
                            }}
                          />
                        )}
                        {selectedCollection.stats?.blank > 0 && (
                          <div
                            className="bg-slate-300"
                            style={{
                              width: `${(selectedCollection.stats?.blank / selectedCollection._count.pages) * 100}%`,
                            }}
                          />
                        )}
                      </div>
                    )}
                  </div>

                  {/* Cena zpracování svazku – jedno číslo v Kč (skutečné odečty, u stránek
                      zpracovaných před jejich záznamem odhad – rozdíl se nezobrazuje).
                      U cizího svazku ji API nevrací (null). */}
                  {selectedCollection.stats?.chargeCzk != null &&
                    (selectedCollection.stats.chargeCredits ?? 0) > 0 && (
                      <div className="flex justify-between text-sm">
                        <span className="text-slate-500">{t('processingCost')}</span>
                        <span className="font-semibold text-slate-800">
                          {t('processingCostValue', {
                            czk: formatCzk(selectedCollection.stats.chargeCzk, locale),
                          })}
                        </span>
                      </div>
                    )}
                </div>
              </details>
            </div>
          </div>
        )}

        {loadingPages ? (
          <div className="flex items-center justify-center py-20">
            <svg className="h-6 w-6 animate-spin text-slate-400" fill="none" viewBox="0 0 24 24">
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
          </div>
        ) : viewMode === 'grid' ? (
          <FileGrid
            pages={pages}
            collections={visibleCollections}
            selected={selected}
            onItemClick={handleItemClick}
            onPageDoubleClick={openPage}
            onCollectionDoubleClick={handleCollectionSelect}
            processingPageIds={processingPageIds}
            showCollections={selectedCollectionId === null}
            onMovePages={readOnly ? undefined : movePages}
            onReorderPages={readOnly ? undefined : reorder}
            onSetSelected={setSelected}
            onSelectAll={handleSelectAll}
            onDeselectAll={handleDeselectAll}
            onProcessPages={processPages}
            onDeletePages={deletePages}
            onImportClick={openUpload}
            focusedItemId={focusedItemId}
            onColumnsChange={setColumnsCount}
            onToggleBlank={readOnly ? undefined : toggleBlank}
            onShareItem={readOnly ? undefined : handleShareItem}
            searchMatchIds={searchMatchIds}
            searchMatchCollectionIds={searchMatchCollectionIds}
            readOnly={readOnly}
          />
        ) : (
          <FileList
            pages={pages}
            collections={visibleCollections}
            selected={selected}
            onToggleSelect={toggleSelect}
            onSelectAll={handleSelectAll}
            onDeselectAll={handleDeselectAll}
            onPageClick={openPage}
            onCollectionClick={handleCollectionSelect}
            onDelete={deletePage}
            processingPageIds={processingPageIds}
            showCollections={selectedCollectionId === null}
            searchMatchIds={searchMatchIds}
            readOnly={readOnly}
          />
        )}

        {/* Drag overlay hint */}
        {contentDragOver && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="rounded-xl bg-blue-600/90 px-8 py-4 text-white shadow-xl">
              <p className="text-lg font-semibold">{t('dropFilesHere')}</p>
            </div>
          </div>
        )}
      </div>

      {/* Upload modal */}
      <ImportDialog
        isOpen={uploadOpen && !readOnly}
        onClose={() => setUploadOpen(false)}
        onPagesImported={handleFilesUploaded}
        collectionId={selectedCollectionId}
      />

      {/* Collection context dialog */}
      {selectedCollection && (
        <CollectionContextDialog
          isOpen={contextDialogOpen && !readOnly}
          onClose={() => setContextDialogOpen(false)}
          collectionId={selectedCollection.id}
          collectionName={selectedCollection.name}
          initialContext={selectedCollection.context}
          initialContextUrls={selectedCollection.contextUrls}
          onSaved={(context, contextUrls, contextLanguage) => {
            setCollections((prev) =>
              prev.map((c) =>
                c.id === selectedCollection.id
                  ? {
                      ...c,
                      context,
                      contextUrls,
                      // Obnovení verze a import vrací i jazyk – podle něj se nabízí překlad kontextu
                      ...(contextLanguage !== undefined ? { contextLanguage } : {}),
                    }
                  : c,
              ),
            );
            setContextDialogOpen(false);
          }}
        />
      )}

      {/* Share dialog */}
      {shareTarget && (
        <ShareDialog
          isOpen={true}
          onClose={() => setShareTarget(null)}
          itemId={shareTarget.id}
          itemType={shareTarget.type}
          itemName={shareTarget.name}
          currentIsPublic={shareTarget.isPublic}
          currentSlug={shareTarget.slug}
          onUpdate={handleShareUpdate}
        />
      )}

      {/* Create collection dialog */}
      <CreateCollectionDialog
        open={createCollectionDialogOpen}
        onClose={() => setCreateCollectionDialogOpen(false)}
        // Svazek patří do právě otevřeného workspace (bez toho vždy do domácího)
        workspaceId={selectedWorkspaceId ?? undefined}
        onCreated={(collection) => {
          void loadCollections();
          handleCollectionSelect(collection.id);
        }}
      />

      {/* Create workspace dialog */}
      <CreateWorkspaceDialog
        open={createWorkspaceDialogOpen}
        onClose={() => setCreateWorkspaceDialogOpen(false)}
        onCreated={(workspace) => {
          setWorkspaces((prev) => [...prev, workspace]);
          handleWorkspaceSelect(workspace.id);
        }}
      />

      {/* Join shared workspace by invite code */}
      <JoinWorkspaceDialog
        open={joinWorkspaceDialogOpen}
        onClose={() => setJoinWorkspaceDialogOpen(false)}
        onJoined={(workspace) => {
          void loadWorkspaces();
          handleWorkspaceSelect(workspace.id);
        }}
      />

      {/* Manage shared workspace: members, invite code, leave */}
      <ManageWorkspaceDialog
        workspaceId={manageWorkspaceId}
        onClose={() => setManageWorkspaceId(null)}
        onChanged={() => {
          void loadWorkspaces();
          if (manageWorkspaceId === selectedWorkspaceId) void loadCollections();
        }}
        onLeft={() => {
          const left = manageWorkspaceId;
          setManageWorkspaceId(null);
          setWorkspaces((prev) => prev.filter((ws) => ws.id !== left));
          void loadWorkspaces();
          const home = workspaces.find((ws) => ws.type === 'home');
          if (left === selectedWorkspaceId && home) handleWorkspaceSelect(home.id);
        }}
      />

      {/* Document panel */}
      <DocumentPanel
        page={panelPage}
        result={panelResult}
        isLoading={panelLoading}
        onClose={() => {
          panelLoad.close();
          setPanelPage(null);
          setPanelResult(null);
          setPanelLoading(false);
          setPageInUrl(null);
        }}
        // Jen pro dokument, který panel pořád ukazuje – zastaralý snímek (rollback
        // z chatu, doběhlé uložení či retranslace po přepnutí stránky) se zahodí
        onResultPatch={(documentId, patch, options) =>
          setPanelResult((prev) => applyResultPatch(prev, documentId, patch, options))
        }
        onChatUsage={(documentId, usage) =>
          setPanelResult((prev) => addChatUsageToDocument(prev, documentId, usage))
        }
        onPageUpdate={(updated) => {
          // Rollback přejmenování může doběhnout po přepnutí stránky – panel jen
          // pro stránku, kterou pořád ukazuje; seznam stránek se aktualizuje vždy
          setPanelPage((prev) => applyResultUpdate(prev, updated));
          setPages((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
        }}
        onRegenerate={panelReadOnly ? undefined : (pageId) => void handleRegenerate(pageId)}
        // Jen pro stránku, která se právě přegenerovává – po přechodu na jinou
        // stránku panel její spinner neukazuje
        isRegenerating={panelRegenerating}
        regenerateStep={panelRegenerating ? regenerateStep : undefined}
        regenerateProgress={panelRegenerating ? regenerateProgress : undefined}
        hasPrevious={panelPageIndex > 0}
        hasNext={panelPageIndex >= 0 && panelPageIndex < pages.length - 1}
        onPrevious={() => {
          if (panelPageIndex > 0) openPage(pages[panelPageIndex - 1]!);
        }}
        onNext={() => {
          if (panelPageIndex >= 0 && panelPageIndex < pages.length - 1) {
            openPage(pages[panelPageIndex + 1]!);
          }
        }}
        highlightQuery={isSearchOpen ? q : undefined}
        search={{
          // Pole drží nezkrácený text (mezera mezi slovy); hledá se a zvýrazňuje `q`
          query: isSearchOpen ? searchQuery : '',
          onQueryChange: handleSearchQueryChange,
          onClear: handleSearchClear,
          navigation: panelSearchNavigation,
          pending: searchPending,
          failed: activeSearch?.failed ?? false,
          truncated: activeSearch?.truncated ?? false,
          onPrevious: () => openPanelPageById(panelSearchNavigation.previousId),
          onNext: () => openPanelPageById(panelSearchNavigation.nextId),
        }}
        onTextSaved={handleTextSaved}
        readOnly={panelReadOnly}
      />
    </AppShell>
  );
}
