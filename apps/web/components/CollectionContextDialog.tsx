'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { apiFetch } from '@/lib/infrastructure/api-client';
import { SAFE_MARKDOWN_COMPONENTS } from '@/lib/markdown';
import { useDialogEscape } from '@/lib/use-dialog-escape';
import { VersionHistory, type RestorableVersion } from './VersionHistory';

interface CollectionContextDialogProps {
  isOpen: boolean;
  onClose: () => void;
  collectionId: string;
  collectionName: string;
  initialContext: string;
  initialContextUrls: string[];
  /**
   * `contextLanguage` jen když se změnil spolu s textem (obnovení verze,
   * import z URL nebo textu – ten kontext píše v jazyce rozhraní);
   * `undefined` = jazyk zůstává.
   */
  onSaved: (context: string, contextUrls: string[], contextLanguage?: string | null) => void;
}

interface FetchContextResponse {
  context?: string;
  contextUrls?: string[];
  contextLanguage?: unknown;
  error?: string;
}

/**
 * Jazyk importovaného kontextu z odpovědi `fetch-context` – rodič podle něj
 * pozná, jestli kontext ukázat a jestli nabízet (placený) překlad. Starší
 * server jazyk nevrací → `undefined` (jazyk zůstává).
 */
function importedContextLanguage(data: FetchContextResponse): string | undefined {
  return typeof data.contextLanguage === 'string' ? data.contextLanguage : undefined;
}

export function CollectionContextDialog({
  isOpen,
  onClose,
  collectionId,
  collectionName,
  initialContext,
  initialContextUrls,
  onSaved,
}: CollectionContextDialogProps): React.JSX.Element | null {
  const t = useTranslations('collection');
  const tc = useTranslations('common');
  const [context, setContext] = useState(initialContext);
  const [contextUrls, setContextUrls] = useState<string[]>(initialContextUrls);
  const [urlInput, setUrlInput] = useState('');
  const [textInput, setTextInput] = useState('');
  const [editing, setEditing] = useState(!initialContext);
  const [saving, setSaving] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Historie verzí kontextu místo editoru/náhledu
  const [showHistory, setShowHistory] = useState(false);
  const [restoring, setRestoring] = useState(false);

  // Formulář se nastavuje jen při otevření (nebo přepnutí svazku). Rodič seznam
  // svazků pravidelně znovu načítá a `initialContextUrls` je pokaždé nové pole –
  // reset při každé změně props mazal rozepsaný kontext i vložený text.
  const initialRef = useRef({ context: initialContext, urls: initialContextUrls });
  initialRef.current = { context: initialContext, urls: initialContextUrls };
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const openedForRef = useRef<string | null>(null);
  // Obsah (ne identita) dat ze serveru – mění se jen při skutečné změně kontextu.
  const incomingKey = JSON.stringify([initialContext, initialContextUrls]);

  useEffect(() => {
    if (!isOpen) {
      openedForRef.current = null;
      return;
    }
    const initial = initialRef.current;
    if (openedForRef.current !== collectionId) {
      openedForRef.current = collectionId;
      setContext(initial.context);
      setContextUrls(initial.urls);
      setUrlInput('');
      setTextInput('');
      setEditing(!initial.context);
      setError(null);
      setShowHistory(false);
    } else if (!editingRef.current) {
      // Kontext se změnil na serveru (doběhlé generování) a uživatel ho
      // needituje – ukázat aktuální; rozepsaná pole zůstávají.
      setContext(initial.context);
      setContextUrls(initial.urls);
    }
  }, [isOpen, collectionId, incomingKey]);

  // Escape nezavírá dialog s rozepsaným textem ani během ukládání/stahování.
  const hasDraft =
    (editing && context !== initialContext) || textInput.trim() !== '' || urlInput.trim() !== '';
  useDialogEscape(isOpen && !hasDraft && !saving && !fetching && !merging && !restoring, onClose);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/collections/${collectionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context, contextUrls }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: unknown };
        throw new Error(typeof data.error === 'string' ? data.error : t('savingFailed'));
      }
      onSaved(context, contextUrls);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : tc('error'));
    } finally {
      setSaving(false);
    }
  }, [t, tc, collectionId, context, contextUrls, onSaved]);

  const handleFetchFromUrl = useCallback(async () => {
    const trimmed = urlInput.trim();
    if (!trimmed) return;
    setFetching(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/collections/${collectionId}/fetch-context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });
      let data: FetchContextResponse;
      try {
        data = (await res.json()) as FetchContextResponse;
      } catch {
        throw new Error(t('serverReturnedStatus', { status: res.status }));
      }
      if (!res.ok) throw new Error(data.error ?? t('downloadFailed'));
      const newContext = data.context ?? '';
      const newUrls = data.contextUrls ?? contextUrls;
      setContext(newContext);
      setContextUrls(newUrls);
      setUrlInput('');
      setEditing(false);
      onSaved(newContext, newUrls, importedContextLanguage(data));
    } catch (err) {
      setError(err instanceof Error ? err.message : tc('error'));
    } finally {
      setFetching(false);
    }
  }, [t, tc, collectionId, urlInput, contextUrls, onSaved]);

  const handleMergeText = useCallback(async () => {
    const trimmed = textInput.trim();
    if (!trimmed) return;
    setMerging(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/collections/${collectionId}/fetch-context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: trimmed }),
      });
      let data: FetchContextResponse;
      try {
        data = (await res.json()) as FetchContextResponse;
      } catch {
        throw new Error(t('serverReturnedStatus', { status: res.status }));
      }
      if (!res.ok) throw new Error(data.error ?? t('mergeFailed'));
      const newContext = data.context ?? '';
      const newUrls = data.contextUrls ?? contextUrls;
      setContext(newContext);
      setContextUrls(newUrls);
      setTextInput('');
      setEditing(false);
      onSaved(newContext, newUrls, importedContextLanguage(data));
    } catch (err) {
      setError(err instanceof Error ? err.message : tc('error'));
    } finally {
      setMerging(false);
    }
  }, [t, tc, collectionId, textInput, contextUrls, onSaved]);

  // Obnovení verze je změna kontextu na serveru: současný stav se tam uloží
  // do historie a svazek dostane text, jazyk i zdroje zvolené verze.
  // Chybu vyhazuje – VersionHistory ji ukáže přímo u obnovované verze.
  const handleRestore = useCallback(
    async (version: RestorableVersion) => {
      setRestoring(true);
      setError(null);
      try {
        const res = await apiFetch(
          `/api/collections/${collectionId}/versions/${version.id}/restore`,
          { method: 'POST' },
        );
        const data = (await res.json().catch(() => ({}))) as {
          context?: unknown;
          contextUrls?: unknown;
          contextLanguage?: unknown;
          error?: unknown;
        };
        if (!res.ok || typeof data.context !== 'string') {
          throw new Error(typeof data.error === 'string' ? data.error : t('restoreFailed'));
        }
        const restoredUrls = Array.isArray(data.contextUrls)
          ? data.contextUrls.filter((u): u is string => typeof u === 'string')
          : [];
        const restoredLanguage =
          typeof data.contextLanguage === 'string' ? data.contextLanguage : null;
        setContext(data.context);
        setContextUrls(restoredUrls);
        setEditing(!data.context);
        setShowHistory(false);
        // Jazyk se obnovuje s textem – rodič podle něj nabízí překlad kontextu.
        onSaved(data.context, restoredUrls, restoredLanguage);
      } finally {
        setRestoring(false);
      }
    },
    [t, collectionId, onSaved],
  );

  // Zahození rozepsané úpravy (z historie – obnovit verzi jde až bez konceptu).
  const handleDiscardDraft = useCallback(() => {
    setContext(initialRef.current.context);
    setUrlInput('');
    setTextInput('');
    setEditing(!initialRef.current.context);
  }, []);

  const handleRemoveUrl = useCallback((urlToRemove: string) => {
    setContextUrls((prev) => prev.filter((u) => u !== urlToRemove));
  }, []);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="collection-context-dialog-title"
        className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-xl bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2
              id="collection-context-dialog-title"
              className="text-base font-semibold text-slate-800"
            >
              {t('contextDialogTitle')}
            </h2>
            <p className="text-xs text-slate-400">{collectionName}</p>
          </div>
          <button
            onClick={onClose}
            aria-label={t('closeContext')}
            className="rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
          >
            <svg
              className="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Context editor / preview */}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          {error && (
            <div className="mb-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">
              {error}
            </div>
          )}

          {(fetching || merging) && (
            <div className="mb-3 overflow-hidden rounded border border-blue-200 bg-blue-50">
              <div className="flex items-center gap-2 px-3 py-2 text-sm text-blue-700">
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
                <span>{fetching ? t('downloadingContext') : t('mergingText')}</span>
              </div>
              <div className="h-1 bg-blue-200">
                <div
                  className="h-full w-2/5 rounded-full bg-blue-600"
                  style={{ animation: 'indeterminate 1.5s ease-in-out infinite' }}
                />
              </div>
            </div>
          )}

          {showHistory ? (
            <div>
              <p className="mb-3 text-xs text-slate-400">{t('contextHistoryHint')}</p>
              {/* Obnovení by rozepsanou úpravu zahodilo (do historie jde text z DB,
                  ne koncept) – nejdřív ji uložit nebo zahodit. */}
              {hasDraft && (
                <div
                  className="mb-3 flex flex-wrap items-center gap-2 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
                  role="status"
                >
                  <span className="min-w-0 flex-1">{t('restoreBlockedByDraft')}</span>
                  <button
                    onClick={handleDiscardDraft}
                    className="shrink-0 rounded border border-amber-300 px-2 py-1 hover:bg-amber-100"
                  >
                    {t('discardDraft')}
                  </button>
                </div>
              )}
              <VersionHistory
                target={{ kind: 'collection', id: collectionId }}
                onRestore={hasDraft || saving || fetching || merging ? undefined : handleRestore}
                confirmRestore
              />
            </div>
          ) : editing ? (
            <textarea
              value={context}
              onChange={(e) => setContext(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
              placeholder={t('contextPlaceholder')}
              rows={15}
              className="w-full resize-none rounded border border-slate-300 px-3 py-2 font-mono text-sm outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400"
            />
          ) : context ? (
            <div className="prose prose-sm prose-stone max-w-none">
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={SAFE_MARKDOWN_COMPONENTS}>
                {context}
              </ReactMarkdown>
            </div>
          ) : (
            <p className="text-center text-sm text-slate-400">{t('noContext')}</p>
          )}
        </div>

        {/* URL import */}
        <div className="shrink-0 border-t border-slate-100 px-6 py-3">
          <label className="mb-1 block text-xs font-medium text-slate-500">
            {t('loadContextFromUrl')}
          </label>
          <div className="flex gap-2">
            <input
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && urlInput.trim()) void handleFetchFromUrl();
                e.stopPropagation();
              }}
              placeholder={t('urlPlaceholder')}
              disabled={fetching}
              className="flex-1 rounded border border-slate-300 px-2.5 py-1.5 text-sm outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400 disabled:opacity-50"
            />
            <button
              onClick={() => void handleFetchFromUrl()}
              disabled={!urlInput.trim() || fetching}
              className="rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-40"
            >
              {fetching ? tc('loading') : t('loadContextButton')}
            </button>
          </div>

          {/* Text input */}
          <div className="mt-3">
            <label className="mb-1 block text-xs font-medium text-slate-500">
              {t('addInfoFromText')}
            </label>
            <textarea
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
              placeholder={t('textPlaceholder')}
              rows={3}
              disabled={merging}
              className="w-full resize-none rounded border border-slate-300 px-2.5 py-1.5 text-sm outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400 disabled:opacity-50"
            />
            <div className="mt-1 flex justify-end">
              <button
                onClick={() => void handleMergeText()}
                disabled={!textInput.trim() || merging}
                className="rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-40"
              >
                {merging ? tc('generating') : t('mergeWithContext')}
              </button>
            </div>
          </div>

          {/* Source URLs list */}
          {contextUrls.length > 0 && (
            <div className="mt-2 space-y-1">
              <span className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
                {t('sources')}
              </span>
              {contextUrls.map((sourceUrl) => (
                <div key={sourceUrl} className="flex items-center gap-1.5 text-xs text-slate-500">
                  <a
                    href={sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-w-0 flex-1 truncate text-blue-600 hover:underline"
                  >
                    {sourceUrl}
                  </a>
                  <button
                    onClick={() => handleRemoveUrl(sourceUrl)}
                    className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-red-500"
                    title={t('removeSource')}
                    aria-label={t('removeSource')}
                  >
                    <svg
                      className="h-3.5 w-3.5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-slate-200 px-6 py-4">
          <div className="flex gap-4">
            {!showHistory && !editing && context && (
              <button
                onClick={() => setEditing(true)}
                className="text-sm text-slate-500 hover:text-slate-700"
              >
                {t('editContext')}
              </button>
            )}
            <button
              onClick={() => setShowHistory((v) => !v)}
              disabled={restoring}
              aria-pressed={showHistory}
              className="text-sm text-slate-500 hover:text-slate-700 disabled:opacity-50"
            >
              {showHistory ? t('contextHistoryBack') : t('contextHistory')}
            </button>
          </div>
          <div className="flex gap-2">
            <button
              onClick={onClose}
              className="rounded border border-slate-200 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50"
            >
              {t('closeContext')}
            </button>
            {editing && !showHistory && (
              <button
                onClick={() => void handleSave()}
                disabled={saving}
                className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {saving ? tc('saving') : t('saveContext')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
