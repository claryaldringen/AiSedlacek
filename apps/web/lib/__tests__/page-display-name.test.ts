import { describe, it, expect } from 'vitest';
import { pageDisplayName } from '../page-display-name';

describe('pageDisplayName', () => {
  it('vlastní název má přednost', () => {
    expect(pageDisplayName({ displayName: 'Folio 1r', filename: 'abc-scan.jpg' }, 'Dokument')).toBe(
      'Folio 1r',
    );
  });

  it('bez názvu použije název souboru bez úložného prefixu', () => {
    expect(
      pageDisplayName(
        { displayName: null, filename: '0f3a9c1e-2b4d-4e6f-8a1b-123456789abc-scan_12.jpg' },
        'Dokument',
      ),
    ).toBe('scan_12.jpg');
  });

  it('prázdný název i soubor → lokalizovaný fallback', () => {
    expect(pageDisplayName({ displayName: '  ', filename: '' }, 'Document')).toBe('Document');
    expect(pageDisplayName({}, 'Document')).toBe('Document');
  });
});
