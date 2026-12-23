import { describe, it, expect } from 'vitest';
import { cleanFilename, pageName } from '../filename';

describe('cleanFilename', () => {
  it('odstraní UUID prefix starších nahrávek', () => {
    expect(cleanFilename('3f2b8c1e-9a4d-4e6f-8b1a-0c2d3e4f5a6b-sken.jpg')).toBe('sken.jpg');
    expect(cleanFilename('3F2B8C1E-9A4D-4E6F-8B1A-0C2D3E4F5A6B-sken.jpg')).toBe('sken.jpg');
  });

  it('nechá jméno začínající datem nebo hexadecimálními znaky', () => {
    expect(cleanFilename('1420-02-15-listina.jpg')).toBe('1420-02-15-listina.jpg');
    expect(cleanFilename('abc-def.png')).toBe('abc-def.png');
    expect(cleanFilename('fa-001.jpg')).toBe('fa-001.jpg');
    expect(cleanFilename('e-mail.png')).toBe('e-mail.png');
  });

  it('nechá jméno, které je jen UUID nebo UUID s příponou', () => {
    expect(cleanFilename('3f2b8c1e-9a4d-4e6f-8b1a-0c2d3e4f5a6b.jpg')).toBe(
      '3f2b8c1e-9a4d-4e6f-8b1a-0c2d3e4f5a6b.jpg',
    );
    expect(cleanFilename('3f2b8c1e-9a4d-4e6f-8b1a-0c2d3e4f5a6b-')).toBe(
      '3f2b8c1e-9a4d-4e6f-8b1a-0c2d3e4f5a6b-',
    );
  });
});

describe('pageName', () => {
  it('dá přednost vlastnímu názvu stránky', () => {
    expect(pageName({ filename: 'sken.jpg', displayName: 'Listina 1' })).toBe('Listina 1');
  });

  it('bez vlastního názvu vrátí očištěné jméno souboru', () => {
    const filename = '3f2b8c1e-9a4d-4e6f-8b1a-0c2d3e4f5a6b-sken.jpg';
    expect(pageName({ filename })).toBe('sken.jpg');
    expect(pageName({ filename, displayName: null })).toBe('sken.jpg');
    expect(pageName({ filename, displayName: '' })).toBe('sken.jpg');
  });
});
