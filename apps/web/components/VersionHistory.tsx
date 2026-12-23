'use client';

import { useState, useEffect } from 'react';
import { useTranslations } from 'next-intl';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { apiFetch } from '@/lib/infrastructure/api-client';
import { SAFE_MARKDOWN_COMPONENTS } from '@/lib/markdown';

interface Version {
  id: string;
  version: number;
  field: string;
  source: string;
  model: string | null;
  createdAt: string;
  content: string;
}

// Source/field label maps are now handled via i18n in the component

interface VersionHistoryProps {
  documentId: string;
  onRestore?: (field: string, content: string) => void;
  /**
   * Změna hodnoty znovu načte seznam (rodič ji zvýší po každém uložení textu
   * a po doběhlé retranslaci) – jinak by nová verze byla vidět až po znovuotevření
   * dokumentu.
   */
  refreshKey?: number;
}

export function VersionHistory({
  documentId,
  onRestore,
  refreshKey = 0,
}: VersionHistoryProps): React.JSX.Element {
  const te = useTranslations('errors');
  const t = useTranslations('versionHistory');

  const sourceLabel = (source: string): string => {
    const map: Record<string, string> = {
      ai_initial: t('sourceAiInitial'),
      ai_retranslate: t('sourceAiRetranslate'),
      ai_regenerate: t('sourceAiRegenerate'),
      manual_edit: t('sourceManualEdit'),
    };
    return map[source] ?? source;
  };

  const fieldLabel = (field: string): string => {
    if (field.startsWith('translation:')) {
      const lang = field.split(':')[1] ?? '';
      return t('fieldTranslation', { lang });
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

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const res = await apiFetch(`/api/documents/${documentId}/versions`);
        const data = res.ok ? ((await res.json()) as Version[]) : null;
        if (cancelled) return;
        setUnavailable(res.status === 404);
        setLoadFailed(!res.ok && res.status !== 404);
        if (data) {
          setVersions(data);
          setLoadedFor(documentId);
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
  }, [documentId, refreshKey, retry]);

  const hasList = loadedFor === documentId;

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

  // Group by field
  const fields = [...new Set(versions.map((v) => v.field))];

  return (
    <div className="space-y-4">
      {loadFailed && (
        <p className="text-xs text-red-600" role="alert">
          {t('loadFailed')}
        </p>
      )}
      {fields.map((field) => {
        const fieldVersions = versions.filter((v) => v.field === field);
        return (
          <div key={field}>
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              {fieldLabel(field)}
            </h4>
            <div className="space-y-1">
              {fieldVersions.map((v) => {
                const isExpanded = expandedId === v.id;
                return (
                  <div key={v.id} className="rounded border border-slate-100 bg-white">
                    <button
                      onClick={() => setExpandedId(isExpanded ? null : v.id)}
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
                      <span className="ml-auto text-slate-400">{timeAgo(v.createdAt)}</span>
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
                          <div className="prose prose-stone prose-xs max-w-none">
                            <ReactMarkdown
                              remarkPlugins={[remarkGfm]}
                              components={SAFE_MARKDOWN_COMPONENTS}
                            >
                              {v.content}
                            </ReactMarkdown>
                          </div>
                        </div>
                        {onRestore && (
                          <div className="border-t border-slate-100 px-3 py-2">
                            <button
                              onClick={() => onRestore(v.field, v.content)}
                              className="rounded bg-slate-800 px-2.5 py-1 text-xs text-white hover:bg-slate-700"
                            >
                              {t('restore')}
                            </button>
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
