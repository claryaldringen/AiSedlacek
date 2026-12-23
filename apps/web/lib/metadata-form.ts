/**
 * Stav formuláře metadat svazku (CollectionMetadataEditor) a jeho synchronizace
 * s daty ze serveru. Čisté funkce – web nemá jsdom, testuje se tady.
 */

export interface CollectionMetadataValues {
  title?: string | null;
  author?: string | null;
  yearFrom?: number | null;
  yearTo?: number | null;
  librarySignature?: string | null;
  abstract?: string | null;
}

export interface MetadataForm {
  title: string;
  author: string;
  yearFrom: string;
  yearTo: string;
  librarySignature: string;
  abstract: string;
}

export const METADATA_FORM_FIELDS = [
  'title',
  'author',
  'yearFrom',
  'yearTo',
  'librarySignature',
  'abstract',
] as const satisfies readonly (keyof MetadataForm)[];

export function toMetadataForm(metadata: CollectionMetadataValues): MetadataForm {
  return {
    title: metadata.title ?? '',
    author: metadata.author ?? '',
    yearFrom: metadata.yearFrom?.toString() ?? '',
    yearTo: metadata.yearTo?.toString() ?? '',
    librarySignature: metadata.librarySignature ?? '',
    abstract: metadata.abstract ?? '',
  };
}

export function metadataFormsEqual(a: MetadataForm, b: MetadataForm): boolean {
  return METADATA_FORM_FIELDS.every((field) => a[field] === b[field]);
}

/** Tělo PATCH požadavku – prázdná pole jako null, roky jako čísla. */
export function metadataFormToPayload(form: MetadataForm): Required<CollectionMetadataValues> {
  const year = (value: string): number | null => {
    const parsed = parseInt(value, 10);
    return value.trim() && Number.isFinite(parsed) ? parsed : null;
  };
  return {
    title: form.title.trim() || null,
    author: form.author.trim() || null,
    yearFrom: year(form.yearFrom),
    yearTo: year(form.yearTo),
    librarySignature: form.librarySignature.trim() || null,
    abstract: form.abstract.trim() || null,
  };
}

export interface MetadataSyncState {
  collectionId: string;
  /** Hodnoty ze serveru, se kterými byl formulář naposledy srovnán. */
  baseline: MetadataForm;
  form: MetadataForm;
}

/**
 * Nový stav formuláře po příchodu dat ze serveru; null = beze změny.
 *
 * - jiný svazek → formulář se vždy přepíše daty nového svazku,
 * - stejný svazek a jiná metadata (např. po „Vygenerovat kontext“) → přepíše se,
 *   jen pokud uživatel nemá rozepsané změny; jinak mu zůstanou a posune se jen
 *   srovnávací základ.
 */
export function syncMetadataForm(
  state: MetadataSyncState,
  collectionId: string,
  incoming: MetadataForm,
): MetadataSyncState | null {
  if (state.collectionId !== collectionId) {
    return { collectionId, baseline: incoming, form: incoming };
  }
  if (metadataFormsEqual(state.baseline, incoming)) return null;
  const dirty = !metadataFormsEqual(state.form, state.baseline);
  return { collectionId, baseline: incoming, form: dirty ? state.form : incoming };
}
