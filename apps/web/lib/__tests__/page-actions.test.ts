import { describe, it, expect } from 'vitest';
import {
  blankToggleTargets,
  changedOrders,
  contextTargetIds,
  isHardDelete,
  parseGlossaryJson,
  planDelete,
  reorderPages,
} from '../page-actions';

const page = (id: string, status: string, document: unknown = null, order = 0) => ({
  id,
  status,
  document,
  order,
});

describe('contextTargetIds', () => {
  it('pravý klik na nevybranou položku se týká jen jí, ne starého výběru', () => {
    expect(contextTargetIds(new Set(['A']), 'D')).toEqual(['D']);
    expect(contextTargetIds(new Set(), 'D')).toEqual(['D']);
  });

  it('pravý klik na vybranou položku se týká celého výběru', () => {
    expect(contextTargetIds(new Set(['A', 'B']), 'B')).toEqual(['A', 'B']);
  });
});

describe('blankToggleTargets', () => {
  const pages = [
    page('p', 'pending'),
    page('e', 'error'),
    page('b', 'blank'),
    page('d', 'done', { id: 'doc' }),
    page('x', 'processing'),
  ];
  const all = pages.map((p) => p.id);

  it('označit jako prázdné jde jen nezpracované stránky – hotové se přeskočí', () => {
    expect(blankToggleTargets(pages, all, true)).toEqual(['p', 'e']);
  });

  it('zrušit označení jde jen u prázdných', () => {
    expect(blankToggleTargets(pages, all, false)).toEqual(['b']);
  });

  it('bere jen stránky z předaných ID', () => {
    expect(blankToggleTargets(pages, ['d', 'zzz'], true)).toEqual([]);
    expect(blankToggleTargets(pages, ['p'], true)).toEqual(['p']);
  });
});

describe('planDelete', () => {
  it('zpracovaná stránka se archivuje, nezpracovaná maže natvrdo', () => {
    expect(isHardDelete(page('a', 'pending'))).toBe(true);
    expect(isHardDelete(page('a', 'error'))).toBe(true);
    expect(isHardDelete(page('a', 'blank'))).toBe(true);
    expect(isHardDelete(page('a', 'done'))).toBe(false);
    expect(isHardDelete(page('a', 'error', { id: 'doc' }))).toBe(false);
  });

  it('jedna archivovaná stránka potvrzení nevyžaduje', () => {
    const plan = planDelete([page('d', 'done', { id: 'doc' }), page('p', 'pending')], ['d']);
    expect(plan.pages.map((p) => p.id)).toEqual(['d']);
    expect(plan).toMatchObject({ hardCount: 0, needsConfirm: false });
  });

  it('jedna natvrdo mazaná stránka potvrzení vyžaduje', () => {
    expect(planDelete([page('p', 'pending')], ['p'])).toMatchObject({
      hardCount: 1,
      needsConfirm: true,
    });
  });

  it('víc stránek potvrzení vyžaduje; ID svazků se vynechají', () => {
    const pages = [page('d1', 'done', {}), page('d2', 'done', {}), page('p', 'blank')];
    const plan = planDelete(pages, ['d1', 'd2', 'collection-1']);
    expect(plan.pages.map((p) => p.id)).toEqual(['d1', 'd2']);
    expect(plan).toMatchObject({ hardCount: 0, needsConfirm: true });
    expect(planDelete(pages, ['collection-1'])).toMatchObject({ pages: [], needsConfirm: false });
  });
});

describe('changedOrders', () => {
  it('vrátí jen stránky, kterým se pořadí změnilo', () => {
    const ordered = [
      page('a', 'done', null, 0),
      page('c', 'done', null, 2),
      page('b', 'done', null, 1),
    ];
    expect(changedOrders(ordered)).toEqual([
      { id: 'c', order: 1 },
      { id: 'b', order: 2 },
    ]);
  });

  it('už seřazený seznam nic neposílá', () => {
    expect(changedOrders([page('a', 'done', null, 0), page('b', 'done', null, 1)])).toEqual([]);
  });
});

describe('reorderPages', () => {
  const pages = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  const ids = (list: { id: string }[] | null): string[] | null => list?.map((p) => p.id) ?? null;

  it('přesune stránky před cíl a za cíl', () => {
    expect(ids(reorderPages(pages, ['d'], 'b', 'before'))).toEqual(['a', 'd', 'b', 'c']);
    expect(ids(reorderPages(pages, ['a'], 'c', 'after'))).toEqual(['b', 'c', 'a', 'd']);
    expect(ids(reorderPages(pages, ['a', 'c'], 'd', 'after'))).toEqual(['b', 'd', 'a', 'c']);
  });

  it('cíl mezi přetahovanými nebo neznámý → null', () => {
    expect(reorderPages(pages, ['a', 'b'], 'b', 'before')).toBeNull();
    expect(reorderPages(pages, ['a'], 'zzz', 'before')).toBeNull();
  });
});

describe('parseGlossaryJson', () => {
  const fallback = [{ term: 'f', definition: 'fallback' }];

  it('vrátí glosář překladu', () => {
    expect(parseGlossaryJson('[{"term":"a","definition":"b"}]', fallback)).toEqual([
      { term: 'a', definition: 'b' },
    ]);
  });

  it('bez JSON, s poškozeným JSON nebo jiným typem vrátí glosář dokumentu', () => {
    expect(parseGlossaryJson(null, fallback)).toBe(fallback);
    expect(parseGlossaryJson('', fallback)).toBe(fallback);
    expect(parseGlossaryJson('[{"term":"a"', fallback)).toBe(fallback);
    expect(parseGlossaryJson('{"term":"a"}', fallback)).toBe(fallback);
  });

  it('vynechá položky bez termínu nebo definice', () => {
    expect(
      parseGlossaryJson('[{"term":"a","definition":"b"},{"term":1},null,"x"]', fallback),
    ).toEqual([{ term: 'a', definition: 'b' }]);
  });
});
