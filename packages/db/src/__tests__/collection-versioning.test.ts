import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Prisma } from '@prisma/client';
import {
  isCollectionVersionCollision,
  withCollectionVersionRetry,
  writeCollectionContext,
} from '../collection-versioning';

const findUnique = vi.fn();
const updateMany = vi.fn();
const versionFindFirst = vi.fn();
const versionCreate = vi.fn();

const tx = {
  collection: { findUnique, updateMany },
  collectionVersion: { findFirst: versionFindFirst, create: versionCreate },
} as unknown as Prisma.TransactionClient;

const PREVIOUS = { context: 'Starý kontext', contextLanguage: 'cs', contextUrls: ['https://a'] };

function versionCollision(): Error {
  return Object.assign(new Error('unique'), {
    code: 'P2002',
    meta: { modelName: 'CollectionVersion', target: ['collectionId', 'version'] },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  findUnique.mockResolvedValue(PREVIOUS);
  updateMany.mockResolvedValue({ count: 1 });
  versionFindFirst.mockResolvedValue(null);
  versionCreate.mockResolvedValue({});
});

describe('writeCollectionContext', () => {
  it('přepíše kontext a předchozí stav uloží jako verzi 1', async () => {
    const result = await writeCollectionContext(tx, {
      collectionId: 'col-1',
      context: 'Nový kontext',
      source: 'ai_translate',
      model: 'model-x',
      data: { contextLanguage: 'en' },
    });

    expect(result).toEqual({ updated: true, versionCreated: true });
    // Zápis je podmíněný právě přečteným textem – verze je přesně to, co UPDATE nahradil
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'col-1', context: 'Starý kontext' },
      data: { contextLanguage: 'en', context: 'Nový kontext' },
    });
    expect(versionCreate).toHaveBeenCalledWith({
      data: {
        collectionId: 'col-1',
        version: 1,
        content: 'Starý kontext',
        contextLanguage: 'cs',
        contextUrls: ['https://a'],
        source: 'ai_translate',
        model: 'model-x',
      },
    });
  });

  it('čísluje od poslední verze svazku a model bez hodnoty uloží jako null', async () => {
    versionFindFirst.mockResolvedValue({ version: 7 });

    await writeCollectionContext(tx, {
      collectionId: 'col-1',
      context: 'Nový kontext',
      source: 'manual_edit',
    });

    expect(versionFindFirst).toHaveBeenCalledWith({
      where: { collectionId: 'col-1' },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    expect(versionCreate.mock.calls[0]![0].data).toMatchObject({
      version: 8,
      source: 'manual_edit',
      model: null,
    });
  });

  it('nezměněný text verzi nevytvoří, ostatní pole zapíše', async () => {
    const result = await writeCollectionContext(tx, {
      collectionId: 'col-1',
      context: 'Starý kontext',
      source: 'manual_edit',
      data: { contextUrls: [] },
    });

    expect(result).toEqual({ updated: true, versionCreated: false });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'col-1', context: 'Starý kontext' },
      data: { contextUrls: [], context: 'Starý kontext' },
    });
    expect(versionCreate).not.toHaveBeenCalled();
  });

  it('skipWhenUnchanged: při shodném textu nezapíše nic, ani ostatní pole', async () => {
    const result = await writeCollectionContext(tx, {
      collectionId: 'col-1',
      context: 'Starý kontext',
      source: 'restore',
      data: { contextLanguage: 'en', contextUrls: [] },
      skipWhenUnchanged: true,
    });

    expect(result).toEqual({ updated: true, versionCreated: false });
    expect(updateMany).not.toHaveBeenCalled();
    expect(versionCreate).not.toHaveBeenCalled();
  });

  it('skipWhenUnchanged: změněný text zapíše i s verzí', async () => {
    const result = await writeCollectionContext(tx, {
      collectionId: 'col-1',
      context: 'Nový kontext',
      source: 'restore',
      skipWhenUnchanged: true,
    });

    expect(result).toEqual({ updated: true, versionCreated: true });
  });

  it('prázdný předchozí kontext se neverzuje (není co obnovovat)', async () => {
    findUnique.mockResolvedValue({ context: '  \n', contextLanguage: null, contextUrls: [] });

    const result = await writeCollectionContext(tx, {
      collectionId: 'col-1',
      context: 'První kontext',
      source: 'ai_generate',
    });

    expect(result).toEqual({ updated: true, versionCreated: false });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(versionCreate).not.toHaveBeenCalled();
  });

  it('neexistující svazek: nic nezapíše', async () => {
    findUnique.mockResolvedValue(null);

    const result = await writeCollectionContext(tx, {
      collectionId: 'missing',
      context: 'x',
      source: 'manual_edit',
    });

    expect(result).toEqual({ updated: false, versionCreated: false });
    expect(updateMany).not.toHaveBeenCalled();
    expect(versionCreate).not.toHaveBeenCalled();
  });

  describe('podmíněný zápis (expectedContext)', () => {
    it('kontext se mezitím změnil → nezapíše nic a verzi nevytvoří', async () => {
      findUnique.mockResolvedValue({ ...PREVIOUS, context: 'Ruční úprava během jobu' });

      const result = await writeCollectionContext(tx, {
        collectionId: 'col-1',
        context: 'Výstup jobu',
        source: 'ai_generate',
        expectedContext: 'Starý kontext',
      });

      expect(result).toEqual({ updated: false, versionCreated: false });
      expect(updateMany).not.toHaveBeenCalled();
      expect(versionCreate).not.toHaveBeenCalled();
    });

    it('změna mezi čtením a zápisem (UPDATE nic nezasáhl) → bez verze, bez opakování', async () => {
      updateMany.mockResolvedValue({ count: 0 });

      const result = await writeCollectionContext(tx, {
        collectionId: 'col-1',
        context: 'Výstup jobu',
        source: 'ai_generate',
        expectedContext: 'Starý kontext',
      });

      expect(result).toEqual({ updated: false, versionCreated: false });
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(versionCreate).not.toHaveBeenCalled();
    });

    it('kontext odpovídá → zapíše a uloží verzi', async () => {
      const result = await writeCollectionContext(tx, {
        collectionId: 'col-1',
        context: 'Výstup jobu',
        source: 'ai_generate',
        expectedContext: 'Starý kontext',
      });

      expect(result).toEqual({ updated: true, versionCreated: true });
      expect(versionCreate.mock.calls[0]![0].data.content).toBe('Starý kontext');
    });
  });

  it('souběžný zápis bez podmínky: přečte nový stav a jako verzi uloží ten', async () => {
    findUnique
      .mockResolvedValueOnce(PREVIOUS)
      .mockResolvedValueOnce({ ...PREVIOUS, context: 'Mezitím zapsaný kontext' });
    updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    const result = await writeCollectionContext(tx, {
      collectionId: 'col-1',
      context: 'Nový kontext',
      source: 'manual_edit',
    });

    expect(result).toEqual({ updated: true, versionCreated: true });
    expect(updateMany).toHaveBeenLastCalledWith({
      where: { id: 'col-1', context: 'Mezitím zapsaný kontext' },
      data: { context: 'Nový kontext' },
    });
    expect(versionCreate).toHaveBeenCalledTimes(1);
    expect(versionCreate.mock.calls[0]![0].data.content).toBe('Mezitím zapsaný kontext');
  });

  it('vzdá to po opakovaném souběžném zápisu', async () => {
    updateMany.mockResolvedValue({ count: 0 });

    await expect(
      writeCollectionContext(tx, { collectionId: 'col-1', context: 'x', source: 'manual_edit' }),
    ).rejects.toThrow('col-1');
    expect(versionCreate).not.toHaveBeenCalled();
  });
});

describe('withCollectionVersionRetry', () => {
  it('při kolizi čísla verze zopakuje celou transakci', async () => {
    // 1. pokus přečte verzi 3 a prohraje závod o číslo 4; 2. pokus přečte 4 a uloží 5.
    versionFindFirst.mockResolvedValueOnce({ version: 3 }).mockResolvedValueOnce({ version: 4 });
    versionCreate.mockRejectedValueOnce(versionCollision()).mockResolvedValueOnce({});
    const run = vi.fn(() =>
      writeCollectionContext(tx, {
        collectionId: 'col-1',
        context: 'Nový kontext',
        source: 'manual_edit',
      }),
    );

    const result = await withCollectionVersionRetry(run);

    expect(result).toEqual({ updated: true, versionCreated: true });
    expect(run).toHaveBeenCalledTimes(2);
    expect(versionCreate.mock.calls[1]![0].data.version).toBe(5);
  });

  it('po opakovaných kolizích chybu vyhodí', async () => {
    const run = vi.fn().mockRejectedValue(versionCollision());

    await expect(withCollectionVersionRetry(run)).rejects.toMatchObject({ code: 'P2002' });
    expect(run).toHaveBeenCalledTimes(5);
  });

  it('jinou chybu (obsazený slug) neopakuje', async () => {
    const slugTaken = Object.assign(new Error('unique'), {
      code: 'P2002',
      meta: { modelName: 'Collection', target: ['slug'] },
    });
    const run = vi.fn().mockRejectedValue(slugTaken);

    await expect(withCollectionVersionRetry(run)).rejects.toBe(slugTaken);
    expect(run).toHaveBeenCalledTimes(1);
    expect(isCollectionVersionCollision(slugTaken)).toBe(false);
  });
});
