'use client';

import { useState, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { apiFetch } from '@/lib/infrastructure/api-client';
import {
  metadataFormToPayload,
  syncMetadataForm,
  toMetadataForm,
  type CollectionMetadataValues,
  type MetadataForm,
  type MetadataSyncState,
} from '@/lib/metadata-form';

interface Props {
  collectionId: string;
  metadata: CollectionMetadataValues;
  hasContext?: boolean;
  onSaved?: () => void;
  /** Cizí svazek – pole jen ke čtení, bez uložení a extrakce z kontextu. */
  readOnly?: boolean;
}

export function CollectionMetadataEditor({
  collectionId,
  metadata,
  hasContext,
  onSaved,
  readOnly = false,
}: Props): React.JSX.Element {
  const t = useTranslations('collection');
  // Formulář + poslední data ze serveru, se kterými byl srovnán. Bez synchronizace
  // by formulář držel hodnoty z prvního renderu: po „Vygenerovat kontext“ by
  // ukazoval stará metadata a „Uložit“ by jimi přepsalo nová.
  const incoming = toMetadataForm(metadata);
  const [sync, setSync] = useState<MetadataSyncState>(() => ({
    collectionId,
    baseline: incoming,
    form: incoming,
  }));
  const synced = syncMetadataForm(sync, collectionId, incoming);
  if (synced) setSync(synced);
  const form = (synced ?? sync).form;
  const setField = (field: keyof MetadataForm, value: string): void =>
    setSync((prev) => ({ ...prev, form: { ...prev.form, [field]: value } }));
  const [saving, setSaving] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/collections/${collectionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(metadataFormToPayload(form)),
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      // Uložené hodnoty jsou nový základ – následné načtení ze serveru (oříznuté
      // mezery apod.) se tak do formuláře propíše.
      setSync((prev) => (prev.form === form ? { ...prev, baseline: form } : prev));
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('savingMetadataFailed'));
    } finally {
      setSaving(false);
    }
  }, [t, collectionId, form, onSaved]);

  const handleExtract = useCallback(async () => {
    setExtracting(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/collections/${collectionId}/extract-metadata`, {
        method: 'POST',
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      const extracted = toMetadataForm((await res.json()) as CollectionMetadataValues);
      setSync((prev) => ({ ...prev, baseline: extracted, form: extracted }));
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('extractionFailed'));
    } finally {
      setExtracting(false);
    }
  }, [t, collectionId, onSaved]);

  const inputClass = readOnly
    ? 'w-full rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-sm text-slate-700 outline-none'
    : 'w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-700 outline-none transition-colors focus:border-blue-400 focus:ring-1 focus:ring-blue-400';
  const labelClass = 'block text-xs font-medium text-slate-500 mb-1';

  return (
    <div className="space-y-3">
      <div>
        <label className={labelClass}>{t('metadataTitle')}</label>
        <input
          type="text"
          value={form.title}
          onChange={(e) => setField('title', e.target.value)}
          placeholder={readOnly ? undefined : t('metadataTitlePlaceholder')}
          readOnly={readOnly}
          className={inputClass}
        />
      </div>
      <div>
        <label className={labelClass}>{t('metadataAuthor')}</label>
        <input
          type="text"
          value={form.author}
          onChange={(e) => setField('author', e.target.value)}
          placeholder={readOnly ? undefined : t('metadataAuthorPlaceholder')}
          readOnly={readOnly}
          className={inputClass}
        />
      </div>
      <div className="flex gap-2">
        <div className="flex-1">
          <label className={labelClass}>{t('metadataYearFrom')}</label>
          <input
            type="number"
            value={form.yearFrom}
            onChange={(e) => setField('yearFrom', e.target.value)}
            placeholder={readOnly ? undefined : '1125'}
            readOnly={readOnly}
            className={inputClass}
          />
        </div>
        <div className="flex-1">
          <label className={labelClass}>{t('metadataYearTo')}</label>
          <input
            type="number"
            value={form.yearTo}
            onChange={(e) => setField('yearTo', e.target.value)}
            placeholder={readOnly ? undefined : '1140'}
            readOnly={readOnly}
            className={inputClass}
          />
        </div>
      </div>
      <div>
        <label className={labelClass}>{t('metadataSignature')}</label>
        <input
          type="text"
          value={form.librarySignature}
          onChange={(e) => setField('librarySignature', e.target.value)}
          placeholder={readOnly ? undefined : 'MS.7756'}
          readOnly={readOnly}
          className={inputClass}
        />
      </div>
      <div>
        <label className={labelClass}>{t('metadataAbstract')}</label>
        <textarea
          value={form.abstract}
          onChange={(e) => setField('abstract', e.target.value)}
          rows={3}
          placeholder={readOnly ? undefined : t('metadataAbstractPlaceholder')}
          readOnly={readOnly}
          className={inputClass + ' resize-none'}
        />
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
      {!readOnly && (
        <div className="flex gap-2">
          <button
            onClick={() => void handleSave()}
            disabled={saving || extracting}
            className="flex-1 rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-700 disabled:opacity-50"
          >
            {saving ? t('savingMetadata') : t('saveMetadata')}
          </button>
          {hasContext && (
            <button
              onClick={() => void handleExtract()}
              disabled={extracting || saving}
              className="flex-1 rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
              title={t('extractMetadataTooltip')}
            >
              {extracting ? t('extractingMetadata') : t('extractMetadataFromContext')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
