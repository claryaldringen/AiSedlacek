import { describe, it, expect } from 'vitest';
import { nextDiscoverPaging } from '../discover-paging';

describe('nextDiscoverPaging', () => {
  it('po plné dávce posune offset právě jednou (ne dvakrát)', () => {
    expect(
      nextDiscoverPaging({
        offset: 10,
        found: 10,
        completed: true,
        serverTotal: 20,
        serverHasMore: true,
      }),
    ).toEqual({ offset: 20, exhausted: false });
  });

  it('server omezil dávku pod požadovaný počet – směr není vyčerpaný', () => {
    // Tlačítko „100 stran“, server vrátí nejvýš 50 a hlásí, že jich je víc.
    expect(
      nextDiscoverPaging({
        offset: 0,
        found: 50,
        completed: true,
        serverTotal: 50,
        serverHasMore: true,
      }),
    ).toEqual({ offset: 50, exhausted: false });
  });

  it('dokončený běh bez dalších stránek směr vyčerpá', () => {
    expect(
      nextDiscoverPaging({
        offset: 20,
        found: 3,
        completed: true,
        serverTotal: 23,
        serverHasMore: false,
      }),
    ).toEqual({ offset: 23, exhausted: true });
  });

  it('po Stop nebo chybě směr nevyčerpá a posune se jen o doručené stránky', () => {
    expect(
      nextDiscoverPaging({
        offset: 20,
        found: 4,
        completed: false,
        serverTotal: null,
        serverHasMore: null,
      }),
    ).toEqual({ offset: 24, exhausted: false });
    expect(
      nextDiscoverPaging({
        offset: 0,
        found: 0,
        completed: false,
        serverTotal: null,
        serverHasMore: null,
      }),
    ).toEqual({ offset: 0, exhausted: false });
  });

  it('dokončený běh bez has_more: vyčerpaný, jen když nic nenašel', () => {
    expect(
      nextDiscoverPaging({
        offset: 0,
        found: 0,
        completed: true,
        serverTotal: null,
        serverHasMore: null,
      }),
    ).toEqual({ offset: 0, exhausted: true });
    expect(
      nextDiscoverPaging({
        offset: 5,
        found: 2,
        completed: true,
        serverTotal: null,
        serverHasMore: null,
      }),
    ).toEqual({ offset: 7, exhausted: false });
  });

  it('offset se nikdy nevrátí zpět', () => {
    expect(
      nextDiscoverPaging({
        offset: 30,
        found: 0,
        completed: true,
        serverTotal: 0,
        serverHasMore: false,
      }).offset,
    ).toBe(30);
  });
});
