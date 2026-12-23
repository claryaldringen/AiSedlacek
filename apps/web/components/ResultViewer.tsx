'use client';

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MarkdownEditor, type MarkdownEditorHandle } from './MarkdownEditor';
import { VersionHistory } from './VersionHistory';
import { formatCzk, resultCharges, type DisplayedCharge } from '@/lib/pricing';
import { isJobErrorCode, type JobErrorCode } from '@ai-sedlacek/shared';
import { visibleContext } from '@/lib/visible-translation';

/** Z odpovědi PATCH dokumentu jen to, z čeho se skládá zobrazený kontext. */
interface SavedDocument {
  context?: string | null;
  translations?: { language: string; context?: string | null }[];
}

/**
 * Lokalizovaná hláška k chybě retranslace podle kódu z workeru – text chyby
 * z workeru je česky a u chyb API by to byla surová zpráva SDK.
 */
const RETRANSLATE_ERROR_KEYS: Partial<Record<JobErrorCode, string>> = {
  translation_changed: 'retranslationErrorChanged',
  output_truncated: 'retranslationErrorTruncated',
  model_refused: 'retranslationErrorRefused',
  empty_output: 'retranslationErrorEmpty',
  insufficient_credit: 'retranslationInsufficientCredit',
  credit_busy: 'retranslationCreditBusy',
  api_error: 'retranslationErrorApi',
  not_found: 'retranslationErrorNotFound',
};
import { apiFetch, apiFetchOk, ApiError } from '@/lib/infrastructure/api-client';
import { runRetranslation, waitForJobEnd, type StartResponse } from '@/lib/job-follow';
import type { ResultPatchOptions } from '@/lib/panel-result';
import { OpenEditorTracker } from '@/lib/panel-guard';
import { affectsSearch } from '@/lib/search-navigation';
import { SAFE_MARKDOWN_COMPONENTS } from '@/lib/markdown';
import { notifyCreditsChanged } from '@/lib/credits-events';

export interface DocumentResult {
  id: string;
  transcription: string;
  detectedLanguage: string;
  translation: string;
  translationLanguage: string;
  context: string;
  glossary: { term: string; definition: string }[];
  cached: boolean;
  // Processing metadata
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  processingTimeMs?: number | null;
  /** Skutečně odečtené kredity za OCR (BIL-11); null = starší dokument, cena odhadem. */
  chargedCredits?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  // Page metadata (passed through)
  hash?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  width?: number | null;
  height?: number | null;
  pageCreatedAt?: string | null;
  // Translation metadata
  translationModel?: string | null;
  translationInputTokens?: number | null;
  translationOutputTokens?: number | null;
  translationChargedCredits?: number | null;
  // Chat v této relaci: tokeny a skutečně odečtené kredity (lib/chat-usage.ts)
  chatInputTokens?: number;
  chatOutputTokens?: number;
  chatModel?: string;
  chatChargedCredits?: number;
  chatChargeIncomplete?: boolean;
}

/**
 * Změna polí dokumentu v panelu: jen změněná pole dokumentu `documentId` –
 * rodič je aplikuje přes `applyResultPatch` nad aktuálním stavem (ne celý
 * snímek, který by vrátil změny uložené mezitím, ani zápis do jiného dokumentu).
 */
export type ResultPatchHandler = (
  documentId: string,
  patch: Partial<DocumentResult>,
  options?: ResultPatchOptions<DocumentResult>,
) => void;

interface ResultViewerProps {
  result: DocumentResult;
  onPatch?: ResultPatchHandler;
  highlightQuery?: string;
  /** Cizí dokument – bez editace textů a obnovy verzí (historie zůstane k prohlížení). */
  readOnly?: boolean;
  /**
   * Je otevřený aspoň jeden editor textu – rozepsaný text by přepnutí stránky
   * zahodilo, panel proto listování blokuje.
   */
  onEditingChange?: (open: boolean) => void;
  /** Uložený přepis nebo překlad (i doběhlá retranslace) – mění počty shod hledání. */
  onTextSaved?: () => void;
}

function processChildren(
  children: React.ReactNode,
  transform: (text: string) => React.ReactNode,
): React.ReactNode {
  return React.Children.map(children, (child) => {
    if (typeof child === 'string') return transform(child);
    return child;
  });
}

function HighlightedMarkdown({
  content,
  query,
}: {
  content: string;
  query?: string;
}): React.JSX.Element {
  if (!query || query.length < 2) {
    return (
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={SAFE_MARKDOWN_COMPONENTS}>
        {content}
      </ReactMarkdown>
    );
  }

  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${escaped})`, 'gi');

  const highlightText = (text: string): React.ReactNode => {
    const parts = text.split(regex);
    if (parts.length <= 1) return text;
    return parts.map((part, i) =>
      regex.test(part) ? (
        <mark key={i} className="bg-yellow-200 rounded px-0.5">
          {part}
        </mark>
      ) : (
        part
      ),
    );
  };

  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        ...SAFE_MARKDOWN_COMPONENTS,
        p: ({ children, ...props }) => <p {...props}>{processChildren(children, highlightText)}</p>,
        li: ({ children, ...props }) => (
          <li {...props}>{processChildren(children, highlightText)}</li>
        ),
        td: ({ children, ...props }) => (
          <td {...props}>{processChildren(children, highlightText)}</td>
        ),
        th: ({ children, ...props }) => (
          <th {...props}>{processChildren(children, highlightText)}</th>
        ),
      }}
    >
      {content}
    </ReactMarkdown>
  );
}

function EditableSection({
  title,
  subtitle,
  content,
  onSave,
  saving,
  highlightQuery,
  readOnly = false,
  lockedReason,
  onEditingChange,
}: {
  title: string;
  subtitle?: string;
  content: string;
  /**
   * Vrací true po úspěšném uložení – při chybě zůstane editor otevřený s rozepsaným
   * textem. Nesmí čekat na navazující práci na pozadí (retranslaci): editor by
   * zůstal otevřený a text dopsaný mezitím by se po zavření zahodil.
   */
  onSave: (newContent: string) => Promise<boolean>;
  saving?: boolean;
  highlightQuery?: string;
  readOnly?: boolean;
  /**
   * Dočasný zámek (běžící retranslace) – úprava ani uložení nejdou, důvod se
   * ukáže v tooltipu a u otevřeného editoru i textem. Rozepsaný text zůstane.
   */
  lockedReason?: string;
  /** Otevření a zavření editoru (i odpojením sekce s otevřeným editorem). */
  onEditingChange?: (editing: boolean) => void;
}): React.JSX.Element {
  const tc = useTranslations('common');
  const [editing, setEditing] = useState(false);
  const editorRef = useRef<MarkdownEditorHandle>(null);
  const [draft, setDraft] = useState('');

  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;
  useEffect(() => {
    if (!editing) return;
    const report = onEditingChangeRef.current;
    report?.(true);
    return () => report?.(false);
  }, [editing]);

  const handleEdit = useCallback((): void => {
    setDraft(content);
    setEditing(true);
  }, [content]);

  const handleSave = useCallback(async (): Promise<void> => {
    const md = editorRef.current?.getMarkdown() ?? draft;
    if (await onSave(md)) setEditing(false);
  }, [draft, onSave]);

  const handleCancel = useCallback((): void => {
    setEditing(false);
  }, []);

  return (
    <div className="flex flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-stone-200 bg-stone-50 px-4 py-2">
        <div>
          <h2 className="text-sm font-semibold text-stone-700">{title}</h2>
          {subtitle && <p className="text-xs text-stone-400">{subtitle}</p>}
        </div>
        {readOnly ? null : !editing ? (
          // Zakázané tlačítko nevyvolá tooltip – title nese obalující span.
          <span title={lockedReason}>
            <button
              onClick={handleEdit}
              disabled={Boolean(lockedReason)}
              className="rounded px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
            >
              {tc('edit')}
            </button>
          </span>
        ) : (
          <div className="flex gap-1">
            <button
              onClick={handleCancel}
              className="rounded px-2 py-1 text-xs text-slate-500 hover:bg-slate-100"
            >
              {tc('cancel')}
            </button>
            <span title={lockedReason}>
              <button
                onClick={() => void handleSave()}
                disabled={saving || Boolean(lockedReason)}
                className="rounded bg-slate-800 px-2 py-1 text-xs text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? tc('saving') : tc('save')}
              </button>
            </span>
          </div>
        )}
      </div>
      {editing && !readOnly ? (
        <div className="p-2">
          {lockedReason && <p className="px-1 pb-2 text-xs text-amber-700">{lockedReason}</p>}
          <MarkdownEditor ref={editorRef} initialValue={content} onChange={setDraft} />
        </div>
      ) : (
        <div className="prose prose-stone prose-sm max-w-none p-4">
          <HighlightedMarkdown content={content} query={highlightQuery} />
        </div>
      )}
    </div>
  );
}

export function ResultViewer({
  result,
  onPatch,
  highlightQuery,
  readOnly = false,
  onEditingChange,
  onTextSaved,
}: ResultViewerProps): React.JSX.Element {
  const t = useTranslations('document');
  const tc = useTranslations('common');
  const locale = useLocale();
  // Otevřené editory (přepis, překlad, kontext) – rodič podle nich blokuje listování
  const [openEditors] = useState(() => new OpenEditorTracker());
  const reportEditing = useCallback(
    (id: string, editing: boolean): void => onEditingChange?.(openEditors.set(id, editing)),
    [onEditingChange, openEditors],
  );
  // Ceny pro panel metadat (BIL-11): skutečný odečet, u starších dokumentů
  // označený odhad, chat přesně; u cizího dokumentu (readOnly) se nezobrazují.
  const charges = resultCharges(result, readOnly);
  const chargeLabel = (charge: DisplayedCharge): string | null =>
    charge
      ? t(
          charge.incomplete
            ? 'chargeValueIncomplete'
            : charge.estimated
              ? 'chargeValueEstimated'
              : 'chargeValue',
          {
            czk: formatCzk(charge.czk, locale),
            credits: charge.credits.toLocaleString(locale),
          },
        )
      : null;
  const [saving, setSaving] = useState(false);
  const [retranslating, setRetranslating] = useState(false);
  // Retranslace čeká na dokončení jiné (předchozí) retranslace téhož dokumentu
  const [waitingForOtherRetranslation, setWaitingForOtherRetranslation] = useState(false);
  // Během retranslace se texty needitují – ruční úprava překladu by se srazila
  // s výsledkem jobu (přepsal by ji) a nová transkripce by spustila další
  // souběžnou retranslaci.
  const retranslateLock = retranslating ? t('editLockedWhileRetranslating') : undefined;

  // Pollování retranslace (vlastní i sledované cizí) jde zastavit přes abort.
  const retranslateAbortRef = useRef<AbortController | null>(null);
  // Vždy aktuální id zobrazeného dokumentu — pro ověření, že doběhlý poll
  // patří k dokumentu, který je stále otevřený. Po odpojení null: poll, který
  // doběhne později, už nic neaplikuje.
  const currentResultIdRef = useRef<string | null>(result.id);
  currentResultIdRef.current = result.id;

  const stopRetranslatePoll = useCallback((): void => {
    retranslateAbortRef.current?.abort();
    retranslateAbortRef.current = null;
  }, []);

  // Úklid pollu při přepnutí na jiný dokument i při unmountu — jinak by poll
  // po dokončení přepsal panel zobrazující už jiný dokument a leakoval.
  useEffect(() => {
    return () => stopRetranslatePoll();
  }, [result.id, stopRetranslatePoll]);
  useEffect(() => {
    return () => {
      currentResultIdRef.current = null;
    };
  }, []);

  // Chyba posledního uložení – bez ní se dřív editace při chybě serveru tvářila
  // jako uložená (apiFetch nevyhazuje na ne-2xx odpovědi, proto apiFetchOk).
  const [saveError, setSaveError] = useState<string | null>(null);
  // Neúspěšná retranslace (useknutý výstup, odmítnutí modelem, konflikt s ruční
  // úpravou, nedostatek kreditu) – bez hlášky by překlad tiše zůstal starý.
  const [retranslateError, setRetranslateError] = useState<string | null>(null);
  // Zvyšuje se po každém uložení a po doběhlé retranslaci – historie verzí se znovu načte.
  const [versionsRefreshKey, setVersionsRefreshKey] = useState(0);

  const saveField = useCallback(
    async (
      field: 'transcription' | 'translation' | 'context',
      value: string,
      // U kontextu: jazyk překladu, u kterého se kontext zobrazuje; `null` =
      // výslovně kontext dokumentu (obnova verze pole `context`).
      translationLanguage: string | null = result.translationLanguage,
      // Obnova verze `context:<jazyk>`: výslovně vlastní kontext toho překladu,
      // i když ho překlad teď nemá (jinak by text skončil v kontextu dokumentu).
      toTranslationContext = false,
    ): Promise<DocumentResult> => {
      setSaving(true);
      setSaveError(null);
      try {
        const body: Record<string, string> = { [field]: value };
        if (field === 'translation' && translationLanguage !== null) {
          body.translationLanguage = translationLanguage;
        }
        // Kontext se zapíše tam, odkud se zobrazuje (vlastní kontext překladu,
        // jinak kontext dokumentu) – rozhodne server podle jazyka.
        if (field === 'context' && translationLanguage !== null) {
          body.contextLanguage = translationLanguage;
          if (toTranslationContext) body.contextTarget = 'translation';
        }
        const res = await apiFetchOk(`/api/documents/${result.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }).catch((e: unknown) => {
          // Chyba serveru nese vlastní hlášku; síťová chyba (offline, abort) obecnou,
          // aby uživatel nepřišel o zpětnou vazbu, že se nic neuložilo.
          setSaveError(e instanceof ApiError ? e.message : tc('unknownError'));
          throw e;
        });
        setVersionsRefreshKey((n) => n + 1);
        // Překlad v jiném jazyce (obnova verze) nemění zobrazený překlad.
        if (field === 'translation' && translationLanguage !== result.translationLanguage) {
          return result;
        }
        // Kontext mohl jít jinam, než odkud se zobrazuje (obnova verze kontextu
        // dokumentu nebo jiného překladu) – do panelu to, co se zobrazuje teď.
        if (field === 'context') {
          const saved = (await res.json().catch(() => null)) as SavedDocument | null;
          const shown = saved
            ? (visibleContext(
                saved.translations?.find((tr) => tr.language === result.translationLanguage),
                saved.context ?? '',
              ) ?? '')
            : value;
          onPatch?.(result.id, { context: shown }, {});
          return { ...result, context: shown };
        }
        // Do panelu jen uložené pole – ne snímek `result` z doby před PATCH
        // (mezitím mohl přibýt návrh z chatu nebo spotřeba chatu).
        onPatch?.(
          result.id,
          { [field]: value },
          field === 'translation' ? { translationLanguage: result.translationLanguage } : {},
        );
        if (affectsSearch(field)) onTextSaved?.();
        return { ...result, [field]: value };
      } finally {
        setSaving(false);
      }
    },
    [result, onPatch, onTextSaved, tc],
  );

  const trySaveField = useCallback(
    async (
      field: 'transcription' | 'translation' | 'context',
      value: string,
      translationLanguage?: string | null,
      toTranslationContext?: boolean,
    ): Promise<boolean> => {
      try {
        await saveField(field, value, translationLanguage, toTranslationContext);
        return true;
      } catch {
        return false;
      }
    },
    [saveField],
  );

  // Retranslace po uložení transkripce: založí job, sleduje ho a po dokončení
  // načte nový překlad. `updated` je stav dokumentu po uložení transkripce.
  const followRetranslation = useCallback(
    async (docId: string, updated: DocumentResult): Promise<void> => {
      stopRetranslatePoll();
      const controller = new AbortController();
      retranslateAbortRef.current = controller;
      const isStale = (): boolean =>
        controller.signal.aborted || currentResultIdRef.current !== docId;
      setRetranslating(true);
      setWaitingForOtherRetranslation(false);
      setRetranslateError(null);
      let followedOther = false;

      // Načte aktuální překlad z DB a aplikuje ho (jen u téhož otevřeného dokumentu)
      const applyLatestTranslation = async (): Promise<void> => {
        const docRes = await apiFetch(`/api/documents/${docId}`);
        if (!docRes.ok) return;
        const doc = (await docRes.json()) as {
          translations: {
            language: string;
            text: string;
            model?: string | null;
            inputTokens?: number | null;
            outputTokens?: number | null;
            chargedCredits?: number | null;
          }[];
        };
        const translation = doc.translations.find(
          (tr: { language: string }) => tr.language === updated.translationLanguage,
        );
        if (translation && !isStale()) {
          // Jen pole překladu nad aktuálním stavem panelu – snímek `updated`
          // z doby uložení transkripce by vrátil mezitím uložený kontext,
          // návrh z chatu i spotřebu chatu.
          onPatch?.(
            docId,
            {
              translation: translation.text,
              translationModel: translation.model,
              translationInputTokens: translation.inputTokens,
              translationOutputTokens: translation.outputTokens,
              translationChargedCredits: translation.chargedCredits,
            },
            { translationLanguage: updated.translationLanguage },
          );
          onTextSaved?.();
          setVersionsRefreshKey((n) => n + 1);
        }
      };

      try {
        // Když už retranslace téhož dokumentu a jazyka běží (409 job_running),
        // počká se na ni a pak se spustí nová s aktuální transkripcí – jinak by
        // se tato úprava do překladu nikdy nepromítla.
        const outcome = await runRetranslation({
          start: async (attempt): Promise<StartResponse> => {
            const res = await apiFetch(`/api/documents/${docId}/retranslate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                language: updated.translationLanguage,
                // Po cizí retranslaci je text z klienta zastaralý – worker vezme
                // aktuální překlad z DB
                ...(attempt === 0 ? { previousTranslation: updated.translation } : {}),
              }),
            });
            const body = (await res.json().catch(() => ({}))) as StartResponse['body'];
            return { status: res.status, body };
          },
          waitForJob: (jobId, own) => {
            if (!own) followedOther = true;
            setWaitingForOtherRetranslation(!own);
            return waitForJobEnd(jobId, {
              fetchStatus: (id) => apiFetch(`/api/pages/process/status?jobId=${id}`),
              signal: controller.signal,
            });
          },
          isStale,
        });
        if (outcome.kind === 'stale') return;

        if (outcome.kind === 'not_started') {
          // Transkripce je uložená, jen překlad se nespustil (kredit, chyba).
          const { status, body } = outcome.response;
          setRetranslateError(
            body.code === 'credit_busy'
              ? t('retranslationCreditBusy')
              : status === 402 || body.error === 'insufficient_tokens'
                ? t('retranslationInsufficientCredit')
                : typeof body.error === 'string'
                  ? body.error
                  : t('retranslationFailed'),
          );
        } else if (outcome.kind === 'still_running') {
          setRetranslateError(t('retranslationStillRunning'));
        } else if (outcome.end.status === 'error') {
          // Hláška podle kódu chyby v jazyce UI; neznámý kód (nebo starší
          // worker bez kódu) → obecná hláška, ne český text z workeru.
          const key = isJobErrorCode(outcome.end.errorCode)
            ? RETRANSLATE_ERROR_KEYS[outcome.end.errorCode]
            : undefined;
          setRetranslateError(t(key ?? 'retranslationFailed'));
        }
        // Nový překlad (vlastní, nebo aspoň ten z dokončené cizí retranslace)
        if ((outcome.kind === 'done' && outcome.end.status === 'completed') || followedOther) {
          await applyLatestTranslation();
        }
      } catch {
        // Síťová chyba při zakládání – transkripce je uložená, překlad beze změny
        if (!isStale()) setRetranslateError(t('retranslationFailed'));
      } finally {
        // Retranslace odečítá kredit – postranní panel si načte zůstatek.
        notifyCreditsChanged();
        // Novější retranslace (další uložení) má vlastní stav; po přepnutí
        // dokumentu (abort, ref vynulován) se zámek editace uvolní.
        if (retranslateAbortRef.current === controller || retranslateAbortRef.current === null) {
          retranslateAbortRef.current = null;
          setRetranslating(false);
          setWaitingForOtherRetranslation(false);
        }
      }
    },
    [onPatch, onTextSaved, stopRetranslatePoll, t],
  );

  const handleTranscriptionSave = useCallback(
    async (newText: string): Promise<boolean> => {
      // Dokument, pro který retranslace poběží – výsledek se aplikuje, jen pokud
      // je při dokončení stále otevřený tentýž dokument.
      const docId = result.id;
      let updated: DocumentResult;
      try {
        updated = await saveField('transcription', newText);
      } catch {
        // Neuložená transkripce nesmí spustit (placenou) retranslaci.
        return false;
      }

      // Retranslace přes job workeru běží na pozadí – uložení je hotové, editor se
      // zavře hned. Dřív zůstal otevřený po celou retranslaci (i minuty) a text
      // dopsaný mezitím se po jejím doběhnutí bez uložení zahodil. Průběh a chyby
      // ukazuje pruh nad texty; funkce všechny chyby zachytává sama.
      void followRetranslation(docId, updated);
      return true;
    },
    [result.id, saveField, followRetranslation],
  );

  return (
    <div className="flex flex-col">
      {saveError && (
        <ErrorBanner
          message={`${t('savingFailed')}: ${saveError}`}
          onDismiss={() => setSaveError(null)}
        />
      )}
      {retranslateError && (
        <ErrorBanner message={retranslateError} onDismiss={() => setRetranslateError(null)} />
      )}
      {retranslating && (
        <div className="overflow-hidden border-b border-blue-200 bg-blue-50">
          <div className="flex items-center gap-2 px-4 py-2 text-sm text-blue-700">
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
            {waitingForOtherRetranslation
              ? t('translationWaitingForPreviousRetranslation')
              : t('translationUpdatingFromTranscription')}
          </div>
          <div className="h-1 bg-blue-200">
            <div
              className="h-full w-2/5 rounded-full bg-blue-600"
              style={{ animation: 'indeterminate 1.5s ease-in-out infinite' }}
            />
          </div>
        </div>
      )}

      {/* Row 1: Transcription | Translation */}
      <div className="grid flex-1 grid-cols-2 divide-x divide-slate-200">
        <div className="flex flex-col">
          <EditableSection
            title={t('transcription')}
            subtitle={t('originalLanguage', { lang: result.detectedLanguage })}
            content={result.transcription}
            onSave={handleTranscriptionSave}
            saving={saving}
            highlightQuery={highlightQuery}
            readOnly={readOnly}
            lockedReason={retranslateLock}
            onEditingChange={(editing) => reportEditing('transcription', editing)}
          />
        </div>
        <div className="flex flex-col">
          <EditableSection
            title={t('translation')}
            subtitle={`${t('translationLanguage', { lang: result.translationLanguage })}${retranslating ? ' ' + t('translationUpdating') : ''}`}
            content={result.translation}
            onSave={(text) => trySaveField('translation', text)}
            saving={saving}
            highlightQuery={highlightQuery}
            readOnly={readOnly}
            lockedReason={retranslateLock}
            onEditingChange={(editing) => reportEditing('translation', editing)}
          />
        </div>
      </div>

      {/* Row 2: Glossary | Context */}
      <div className="grid grid-cols-2 divide-x divide-slate-200 border-t border-slate-200">
        <div className="flex flex-col">
          {result.glossary.length > 0 ? (
            <div>
              <div className="border-b border-stone-200 bg-stone-50 px-4 py-2">
                <h2 className="text-sm font-semibold text-stone-700">{t('glossary')}</h2>
              </div>
              <div className="p-4">
                <dl className="space-y-2">
                  {result.glossary.map((entry, i) => (
                    <div key={i}>
                      <dt className="text-sm font-semibold text-stone-800">{entry.term}</dt>
                      <dd className="mt-0.5 text-sm text-stone-600">{entry.definition}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </div>
          ) : (
            <div>
              <div className="border-b border-stone-200 bg-stone-50 px-4 py-2">
                <h2 className="text-sm font-semibold text-stone-700">{t('glossary')}</h2>
              </div>
              <div className="p-4 text-sm text-slate-400">{t('noTerms')}</div>
            </div>
          )}
        </div>
        <div className="flex flex-col">
          <EditableSection
            title={t('context')}
            content={result.context || ''}
            onSave={(text) => trySaveField('context', text)}
            saving={saving}
            readOnly={readOnly}
            onEditingChange={(editing) => reportEditing('context', editing)}
          />
        </div>
      </div>

      {/* Row 3: Metadata | Version history */}
      <div className="grid grid-cols-2 divide-x divide-slate-200 border-t border-slate-200">
        {/* Metadata */}
        <div>
          <details>
            <summary className="cursor-pointer border-b border-stone-200 bg-stone-50 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-100">
              {t('metadata')}
            </summary>
            <div className="divide-y divide-stone-100 text-sm">
              <MetadataGroup title={t('processingSection')}>
                {/* Model a tokeny (z nich a ceníku se dá dopočítat útrata vlastníka)
                    u cizího dokumentu nezobrazovat – API je čtenáři ani nevrací */}
                <MetadataRow label="Model" value={readOnly ? null : result.model} />
                <MetadataRow
                  label={t('tokens')}
                  value={
                    !readOnly && (result.inputTokens != null || result.outputTokens != null)
                      ? t('tokensInOut', {
                          in: (result.inputTokens ?? 0).toLocaleString(locale),
                          out: (result.outputTokens ?? 0).toLocaleString(locale),
                        })
                      : null
                  }
                />
                <MetadataRow
                  label={t('processingTime')}
                  value={
                    result.processingTimeMs != null ? formatDuration(result.processingTimeMs) : null
                  }
                />
                <MetadataRow label={t('totalPrice')} value={chargeLabel(charges.ocr)} />
                <MetadataRow
                  label={t('createdAt')}
                  value={result.createdAt ? formatDate(result.createdAt, locale) : null}
                />
                <MetadataRow
                  label={t('updatedAt')}
                  value={result.updatedAt ? formatDate(result.updatedAt, locale) : null}
                />
              </MetadataGroup>

              {!readOnly && (result.translationModel || result.translationInputTokens != null) && (
                <MetadataGroup title={t('translationSection')}>
                  <MetadataRow label="Model" value={result.translationModel} />
                  <MetadataRow
                    label={t('tokens')}
                    value={
                      result.translationInputTokens != null ||
                      result.translationOutputTokens != null
                        ? t('tokensInOut', {
                            in: (result.translationInputTokens ?? 0).toLocaleString(locale),
                            out: (result.translationOutputTokens ?? 0).toLocaleString(locale),
                          })
                        : null
                    }
                  />
                  <MetadataRow label={t('totalPrice')} value={chargeLabel(charges.translation)} />
                </MetadataGroup>
              )}

              {((result.chatInputTokens ?? 0) > 0 || charges.chat) && (
                <MetadataGroup title={t('chat')}>
                  <MetadataRow label="Model" value={result.chatModel} />
                  <MetadataRow
                    label={t('tokens')}
                    value={t('tokensInOut', {
                      in: (result.chatInputTokens ?? 0).toLocaleString(locale),
                      out: (result.chatOutputTokens ?? 0).toLocaleString(locale),
                    })}
                  />
                  <MetadataRow label={t('totalPrice')} value={chargeLabel(charges.chat)} />
                </MetadataGroup>
              )}

              {charges.total && (
                <MetadataGroup title={t('grandTotal')}>
                  <MetadataRow label={t('totalGrandPrice')} value={chargeLabel(charges.total)} />
                </MetadataGroup>
              )}

              {(result.mimeType || result.width || result.hash) && (
                <MetadataGroup title={t('imageSection')}>
                  <MetadataRow label={t('format')} value={result.mimeType} />
                  <MetadataRow
                    label={t('dimensions')}
                    value={
                      result.width && result.height ? `${result.width} × ${result.height} px` : null
                    }
                  />
                  <MetadataRow
                    label={t('fileSize')}
                    value={result.fileSize != null ? formatFileSize(result.fileSize) : null}
                  />
                  <MetadataRow
                    label={t('uploadedAt')}
                    value={result.pageCreatedAt ? formatDate(result.pageCreatedAt, locale) : null}
                  />
                  <MetadataRow label={t('sha256')} value={result.hash} mono />
                </MetadataGroup>
              )}
            </div>
          </details>
        </div>

        {/* Version history */}
        <div>
          <details>
            <summary className="cursor-pointer border-b border-stone-200 bg-stone-50 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-100">
              {t('versionHistory')}
            </summary>
            <div className="p-4">
              <VersionHistory
                target={{ kind: 'document', id: result.id }}
                refreshKey={versionsRefreshKey}
                onRestore={
                  // Obnova překladu/transkripce by se během retranslace srazila s jobem.
                  readOnly || retranslating
                    ? undefined
                    : ({ field, content }) => {
                        if (field === 'transcription') {
                          void handleTranscriptionSave(content);
                        } else if (field.startsWith('translation:')) {
                          // Verze nese jazyk v názvu pole – obnovit do něj, ne do zobrazeného.
                          void trySaveField(
                            'translation',
                            content,
                            field.slice('translation:'.length),
                          );
                        } else if (field.startsWith('context:')) {
                          // Vlastní kontext překladu – verze nese jazyk v názvu pole
                          void trySaveField(
                            'context',
                            content,
                            field.slice('context:'.length),
                            true,
                          );
                        } else if (field === 'context') {
                          // Kontext dokumentu – ne kontext zobrazeného překladu
                          void trySaveField('context', content, null);
                        }
                      }
                }
              />
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}

function ErrorBanner({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss: () => void;
}): React.JSX.Element {
  const tc = useTranslations('common');
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700"
    >
      <span>{message}</span>
      <button
        onClick={onDismiss}
        className="rounded px-2 py-0.5 text-xs text-red-600 hover:bg-red-100"
        aria-label={tc('close')}
      >
        ×
      </button>
    </div>
  );
}

function MetadataGroup({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="px-4 py-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-stone-400">
        {title}
      </h3>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">{children}</dl>
    </div>
  );
}

function MetadataRow({
  label,
  value,
  mono,
}: {
  label: string;
  value: string | number | null | undefined;
  mono?: boolean;
}): React.JSX.Element | null {
  if (value == null || value === '') return null;
  return (
    <>
      <dt className="text-stone-500">{label}</dt>
      <dd className={`text-stone-800 ${mono ? 'truncate font-mono text-xs leading-5' : ''}`}>
        {value}
      </dd>
    </>
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return `${m} min ${rest} s`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string, locale: string): string {
  const d = new Date(iso);
  return d.toLocaleString(locale, {
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
