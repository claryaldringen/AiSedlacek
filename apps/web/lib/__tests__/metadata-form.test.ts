import { describe, it, expect } from 'vitest';
import {
  metadataFormToPayload,
  syncMetadataForm,
  toMetadataForm,
  type MetadataSyncState,
} from '../metadata-form';

const empty = toMetadataForm({});
const generated = toMetadataForm({ title: 'Kronika', yearFrom: 1125, yearTo: 1140 });

function state(overrides: Partial<MetadataSyncState> = {}): MetadataSyncState {
  return { collectionId: 'a', baseline: empty, form: empty, ...overrides };
}

describe('toMetadataForm', () => {
  it('null a undefined převede na prázdné řetězce, roky na text', () => {
    expect(toMetadataForm({ title: null, yearFrom: 1348 })).toEqual({
      title: '',
      author: '',
      yearFrom: '1348',
      yearTo: '',
      librarySignature: '',
      abstract: '',
    });
  });
});

describe('metadataFormToPayload', () => {
  it('ořeže mezery, prázdná pole pošle jako null a roky jako čísla', () => {
    expect(
      metadataFormToPayload({ ...empty, title: '  Kronika ', yearFrom: '1125', yearTo: ' ' }),
    ).toEqual({
      title: 'Kronika',
      author: null,
      yearFrom: 1125,
      yearTo: null,
      librarySignature: null,
      abstract: null,
    });
  });

  it('nečíselný rok pošle jako null, ne NaN', () => {
    expect(metadataFormToPayload({ ...empty, yearFrom: 'abc' }).yearFrom).toBeNull();
  });
});

describe('syncMetadataForm', () => {
  it('beze změny dat ze serveru nic nedělá', () => {
    expect(syncMetadataForm(state(), 'a', empty)).toBeNull();
    const dirty = state({ form: { ...empty, title: 'rozepsáno' } });
    expect(syncMetadataForm(dirty, 'a', empty)).toBeNull();
  });

  it('nová metadata téhož svazku převezme, pokud uživatel nic nerozepsal', () => {
    expect(syncMetadataForm(state(), 'a', generated)).toEqual({
      collectionId: 'a',
      baseline: generated,
      form: generated,
    });
  });

  it('rozepsané změny nová metadata nepřepíšou', () => {
    const form = { ...empty, title: 'rozepsáno' };
    expect(syncMetadataForm(state({ form }), 'a', generated)).toEqual({
      collectionId: 'a',
      baseline: generated,
      form,
    });
  });

  it('po přechodu na jiný svazek ukáže jeho metadata i přes rozepsané změny', () => {
    const form = { ...empty, title: 'rozepsáno' };
    expect(syncMetadataForm(state({ form }), 'b', generated)).toEqual({
      collectionId: 'b',
      baseline: generated,
      form: generated,
    });
  });
});
