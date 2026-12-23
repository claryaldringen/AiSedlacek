import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQueryRaw = vi.fn();

vi.mock('@/lib/infrastructure/db', () => ({
  prisma: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));

import { JS_TRIM_CHARACTERS, countContextsToFix } from '../fix-contexts-count';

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

describe('countContextsToFix', () => {
  /** Dotaz tak, jak šel do DB: SQL s `?` místo parametrů a jeho parametry. */
  function query(call: unknown[]): { sql: string; values: unknown[] } {
    const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
    return { sql: strings.join('?').replace(/\s+/g, ' ').trim(), values };
  }

  it('sečte kontexty dokumentů a vlastní kontexty překladů – jen počty, bez textů', async () => {
    mockQueryRaw.mockResolvedValueOnce([{ count: 3 }]).mockResolvedValueOnce([{ count: 2 }]);

    expect(await countContextsToFix('col-1')).toBe(5);

    expect(mockQueryRaw.mock.calls.map(query)).toEqual([
      {
        sql:
          'SELECT COUNT(*)::int AS count FROM "Document" d JOIN "Page" p ON p."id" = d."pageId" ' +
          'WHERE p."collectionId" = ? AND p."status" = \'done\' AND btrim(d."context", ?) <> \'\'',
        values: ['col-1', JS_TRIM_CHARACTERS],
      },
      {
        sql:
          'SELECT COUNT(*)::int AS count FROM "Translation" t ' +
          'JOIN "Document" d ON d."id" = t."documentId" JOIN "Page" p ON p."id" = d."pageId" ' +
          'WHERE p."collectionId" = ? AND p."status" = \'done\' AND btrim(t."context", ?) <> \'\'',
        values: ['col-1', JS_TRIM_CHARACTERS],
      },
    ]);
  });

  it('prázdný výsledek = 0', async () => {
    mockQueryRaw.mockResolvedValue([]);
    expect(await countContextsToFix('col-1')).toBe(0);
  });
});
