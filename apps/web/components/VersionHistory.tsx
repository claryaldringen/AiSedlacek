'use client';

import { useState, useEffect, useCallback } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { apiFetch } from '@/lib/infrastructure/api-client';
import { SAFE_MARKDOWN_COMPONENTS } from '@/lib/markdown';

/**
 * Čí historie se zobrazuje:
 * - `document` – verze polí dokumentu (transkripce, kontext, překlady), seznam
 *   vrací i texty;
 * - `collection` – verze kontextu svazku; seznam je bez textů (bývají dlouhé),
 *   text se načte až po rozbalení verze.
 */
export type VersionHistoryTarget =
  | { kind: 'document'; id: string }
  | { kind: 'collection'; id: string };

interface Version {
  id: string;
  version: number;
  /** Jen u dokumentů – verze kontextu svazku mají jediné pole. */
  field?: string;
  source: string;
  model: string | null;
  createdAt: string;
  /** U svazku chybí, dokud se verze nerozbalí. */
  content?: string;
  /** Jen u svazku – jazyk kontextu v té verzi. */
  contextLanguage?: string | null;
}

export interface RestorableVersion {
  id: string;
  /** U verzí kontextu svazku vždy `context`. */
  field: string;
  content: string;
}

const COLLECTION_FIELD = 'context';

function listUrl(target: VersionHistoryTarget): string {
  return target.kind === 'document'
    ? `/api/documents/${target.id}/versions`
    : `/api/collections/${target.id}/versions`;
}

// Source/field label maps are now handled via i18n in the component

interface VersionHistoryProps {
  target: VersionHistoryTarget;
  /**
   * Bez hodnoty se obnovení nenabízí. Vrácený Promise drží tlačítko neaktivní;
   * když skončí chybou, její zpráva se ukáže přímo u obnovované verze.
   */
  onRestore?: (version: RestorableVersion) => void | Promise<void>;
  /** Před obnovením se zeptat (druhý krok přímo u verze). */
  confirmRestore?: boolean;
  /**
   * Změna hodnoty znovu načte seznam (rodič ji zvýší po každém uložení textu
   * a po doběhlé retranslaci) – jinak by nová verze byla vidět až po znovuotevření
   * dokumentu.
   */
  refreshKey?: number;
}

export function VersionHistory({
  target,
  onRestore,
  confirmRestore = false,
  refreshKey = 0,
}: VersionHistoryProps): React.JSX.Element {
  const te = useTranslations('errors');
  const t = useTranslations('versionHistory');
  const locale = useLocale();
  const { kind, id: targetId } = target;
  // Klíč cíle – dokument a svazek se stejným ID se nesmí zaměnit.
  const targetKey = `${kind}:${targetId}`;

  const sourceLabel = (source: string): string => {
    const map: Record<string, string> = {
      ai_initial: t('sourceAiInitial'),
      ai_retranslate: t('sourceAiRetranslate'),
      ai_regenerate: t('sourceAiRegenerate'),
      manual_edit: t('sourceManualEdit'),
    };
    // Verze kontextu svazku nese stav PŘED změnou – popisek říká, co ho nahradilo.
    const collectionMap: Record<string, string> = {
      manual_edit: t('replacedByManualEdit'),
      ai_generate: t('replacedByAiGenerate'),
      ai_import: t('replacedByAiImport'),
      ai_translate: t('replacedByAiTranslate'),
      restore: t('replacedByRestore'),
    };
    return (kind === 'collection' ? collectionMap[source] : map[source]) ?? source;
  };

  const fieldLabel = (field: string): string => {
    if (field.startsWith('translation:')) {
      const lang = field.split(':')[1] ?? '';
      return t('fieldTranslation', { lang });
    }
    if (field.startsWith('context:')) {
      // Vlastní kontext překladu v daném jazyce
      return t('fieldTranslationContext', { lang: field.split(':')[1] ?? '' });
    }
    const map: Record<string, string> = {
      transcription: t('fieldTranscription'),
      context: t('fieldContext'),
    };
    return map[field] ?? field;
  };

  const timeAgo = (dateStr: string): string => {
    const diff = Date.now() - new Date(dateStr).getTime();
    const minutes = Math.floor(diff / 60000);
    if (minutes < 1) return t('justNow');
    if (minutes < 60) return t('minutesAgo', { n: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t('hoursAgo', { n: hours });
    const days = Math.floor(hours / 24);
    return t('daysAgo', { n: days });
  };

  const absoluteDate = (dateStr: string): string =>
    new Date(dateStr).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });

  const [versions, setVersions] = useState<Version[]>([]);
  const [loading, setLoading] = useState(true);
  // 404 = historii nesmíme číst (veřejný dokument cizího uživatele) – to není
  // totéž co „žádná historie".
  const [unavailable, setUnavailable] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Chyba serveru nebo sítě – dřív se ukázala jako „žádná historie“.
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  // Dokument, jehož verze jsou právě ve stavu – při obnově (refreshKey) zůstane
  // seznam viditelný, „Načítám“ se ukáže jen při prvním načtení a změně dokumentu.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  // Texty verzí načtené až po rozbalení (svazek) – podle ID verze.
  const [contents, setContents] = useState<Record<string, string>>({});
  const [contentFailedId, setContentFailedId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  // Chyba obnovení u konkrétní verze – seznam bývá dlouhý, hláška jinde by nebyla vidět.
  const [restoreError, setRestoreError] = useState<{ id: string; message: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const res = await apiFetch(listUrl({ kind, id: targetId }));
        const data = res.ok ? ((await res.json()) as Version[]) : null;
        if (cancelled) return;
        setUnavailable(res.status === 404);
        setLoadFailed(!res.ok && res.status !== 404);
        if (data) {
          setVersions(data);
          setLoadedFor(targetKey);
        }
      } catch {
        if (!cancelled) setLoadFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [kind, targetId, targetKey, refreshKey, retry]);

  const loadContent = useCallback(
    async (versionId: string): Promise<void> => {
      setContentFailedId(null);
      try {
        const res = await apiFetch(`/api/collections/${targetId}/versions/${versionId}`);
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as { content?: unknown };
        if (typeof data.content !== 'string') throw new Error('invalid');
        const content = data.content;
        setContents((prev) => ({ ...prev, [versionId]: content }));
      } catch {
        setContentFailedId(versionId);
      }
    },
    [targetId],
  );

  const toggle = (v: Version): void => {
    setConfirmingId(null);
    setRestoreError(null);
    if (expandedId === v.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(v.id);
    if (v.content === undefined && contents[v.id] === undefined) void loadContent(v.id);
  };

  const restore = async (v: Version, content: string): Promise<void> => {
    if (!onRestore) return;
    setRestoringId(v.id);
    setRestoreError(null);
    try {
      await onRestore({ id: v.id, field: v.field ?? COLLECTION_FIELD, content });
    } catch (err) {
      setRestoreError({
        id: v.id,
        message: err instanceof Error && err.message ? err.message : t('restoreFailed'),
      });
    } finally {
      setRestoringId(null);
      setConfirmingId(null);
    }
  };

  const hasList = loadedFor === targetKey;

  if (loading && !hasList) {
    return <p className="py-4 text-center text-xs text-slate-400">{t('loading')}</p>;
  }

  if (loadFailed && !hasList) {
    return (
      <div className="py-4 text-center text-xs" role="alert">
        <p className="text-red-600">{t('loadFailed')}</p>
        <button
          onClick={() => setRetry((n) => n + 1)}
          className="mt-2 rounded border border-slate-200 px-2.5 py-1 text-slate-600 hover:bg-slate-50"
        >
          {te('tryAgain')}
        </button>
      </div>
    );
  }

  if (unavailable) {
    return <p className="py-4 text-center text-xs text-slate-400">{t('historyUnavailable')}</p>;
  }

  if (versions.length === 0) {
    return <p className="py-4 text-center text-xs text-slate-400">{t('noHistory')}</p>;
  }

  // Group by field (verze kontextu svazku tvoří jedinou skupinu bez nadpisu)
  const fields = [...new Set(versions.map((v) => v.field ?? COLLECTION_FIELD))];

  return (
    <div className="space-y-4">
      {loadFailed && (
        <p className="text-xs text-red-600" role="alert">
          {t('loadFailed')}
        </p>
      )}
      {fields.map((field) => {
        const fieldVersions = versions.filter((v) => (v.field ?? COLLECTION_FIELD) === field);
        return (
          <div key={field}>
            {kind === 'document' && (
              <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                {fieldLabel(field)}
              </h4>
            )}
            <div className="space-y-1">
              {fieldVersions.map((v) => {
                const isExpanded = expandedId === v.id;
                const content = v.content ?? contents[v.id];
                return (
                  <div key={v.id} className="rounded border border-slate-100 bg-white">
                    <button
                      onClick={() => toggle(v)}
                      aria-expanded={isExpanded}
                      className="flex w-full items-center gap-3 px-3 py-2 text-left text-xs hover:bg-slate-50"
                    >
                      <span className="font-mono text-slate-300">v{v.version}</span>
                      <span
                        className={[
                          'rounded px-1.5 py-0.5 text-[10px] font-medium',
                          v.source.startsWith('ai')
                            ? 'bg-blue-50 text-blue-600'
                            : 'bg-amber-50 text-amber-600',
                        ].join(' ')}
                      >
                        {sourceLabel(v.source)}
                      </span>
                      {v.model && <span className="text-[10px] text-slate-300">{v.model}</span>}
                      {v.contextLanguage && (
                        <span className="text-[10px] uppercase text-slate-400">
                          {v.contextLanguage}
                        </span>
                      )}
                      <span className="ml-auto text-slate-400" title={absoluteDate(v.createdAt)}>
                        {kind === 'collection' ? absoluteDate(v.createdAt) : timeAgo(v.createdAt)}
                      </span>
                      <svg
                        className={`h-3 w-3 text-slate-400 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="m19.5 8.25-7.5 7.5-7.5-7.5"
                        />
                      </svg>
                    </button>

                    {isExpanded && (
                      <div className="border-t border-slate-100">
                        <div className="max-h-60 overflow-y-auto p-3">
                          {content !== undefined ? (
                            <div className="prose prose-stone prose-xs max-w-none">
                              <ReactMarkdown
                                remarkPlugins={[remarkGfm]}
                                components={SAFE_MARKDOWN_COMPONENTS}
                              >
                                {content}
                              </ReactMarkdown>
                            </div>
                          ) : contentFailedId === v.id ? (
                            <div className="text-center text-xs" role="alert">
                              <p className="text-red-600">{t('contentLoadFailed')}</p>
                              <button
                                onClick={() => void loadContent(v.id)}
                                className="mt-2 rounded border border-slate-200 px-2.5 py-1 text-slate-600 hover:bg-slate-50"
                              >
                                {te('tryAgain')}
                              </button>
                            </div>
                          ) : (
                            <p className="text-center text-xs text-slate-400">{t('loading')}</p>
                          )}
                        </div>
                        {restoreError?.id === v.id && (
                          <p
                            className="border-t border-red-100 bg-red-50 px-3 py-2 text-xs text-red-600"
                            role="alert"
                          >
                            {restoreError.message}
                          </p>
                        )}
                        {onRestore && content !== undefined && (
                          <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 px-3 py-2">
                            {confirmRestore && confirmingId === v.id ? (
                              <>
                                <span className="text-xs text-slate-600">
                                  {t('restoreConfirm')}
                                </span>
                                <button
                                  onClick={() => void restore(v, content)}
                                  disabled={restoringId !== null}
                                  className="rounded bg-slate-800 px-2.5 py-1 text-xs text-white hover:bg-slate-700 disabled:opacity-50"
                                >
                                  {t('restoreConfirmYes')}
                                </button>
                                <button
                                  onClick={() => setConfirmingId(null)}
                                  disabled={restoringId !== null}
                                  className="rounded border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                                >
                                  {t('restoreConfirmNo')}
                                </button>
                              </>
                            ) : (
                              <button
                                onClick={() =>
                                  confirmRestore ? setConfirmingId(v.id) : void restore(v, content)
                                }
                                disabled={restoringId !== null}
                                className="rounded bg-slate-800 px-2.5 py-1 text-xs text-white hover:bg-slate-700 disabled:opacity-50"
                              >
                                {t('restore')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
