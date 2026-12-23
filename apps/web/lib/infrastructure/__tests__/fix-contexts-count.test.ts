import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQueryRaw = vi.fn();

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));

import { JS_TRIM_CHARACTERS, countDocumentContextsToFix } from '../fix-contexts-count';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('JS_TRIM_CHARACTERS – stejná množina jako String.prototype.trim', () => {
  // Worker filtruje `context.trim() !== ''`; routa počítá v SQL přes btrim s touto
  // množinou. Kdyby se lišily, routa by slíbila jiný počet volání, než worker udělá.
  it('obsahuje právě ty znaky BMP, které trim() ořezává', () => {
    const trimmed: string[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      const char = String.fromCharCode(code);
      if (char.trim() === '') trimmed.push(char);
    }
    expect([...JS_TRIM_CHARACTERS].sort()).toEqual(trimmed.sort());
  });
});

describe('countDocumentContextsToFix', () => {
  it('ptá se jen na počet: zpracované stránky svazku, kontext neprázdný po ořezu', async () => {
    mockQueryRaw.mockResolvedValue([{ count: 3 }]);

    expect(await countDocumentContextsToFix('col-1')).toBe(3);

    const [strings, ...values] = mockQueryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?').replace(/\s+/g, ' ').trim();
    expect(sql).toBe(
      'SELECT COUNT(*)::int AS count FROM "Document" d JOIN "Page" p ON p."id" = d."pageId" ' +
        'WHERE p."collectionId" = ? AND p."status" = \'done\' AND btrim(d."context", ?) <> \'\'',
    );
    expect(values).toEqual(['col-1', JS_TRIM_CHARACTERS]);
  });

  it('prázdný výsledek = 0', async () => {
    mockQueryRaw.mockResolvedValue([]);
    expect(await countDocumentContextsToFix('col-1')).toBe(0);
  });
});
