/**
 * Čistá logika akcí nad stránkami ve workspace (kontextové menu, mazání,
 * prázdné stránky, řazení) – bez Reactu, aby šla jednotkově testovat.
 */

interface PageLike {
  id: string;
  status: string;
  document?: unknown;
}

/**
 * Položky, kterých se týká akce z kontextového menu: pravý klik na vybranou
 * položku = celý výběr, na nevybranou = jen ona. (Výběr se při pravém kliku
 * na nevybranou položku teprve mění – akce menu se proto nesmí řídit stavem
 * výběru z doby sestavení menu.)
 */
export function contextTargetIds(selected: ReadonlySet<string>, clickedId: string): string[] {
  return selected.has(clickedId) ? Array.from(selected) : [clickedId];
}

/** Stránka, kterou lze poslat ke zpracování. */
export function isProcessable(page: PageLike): boolean {
  return page.status === 'pending' || page.status === 'error';
}

/**
 * Stránky, u kterých má přepnutí „prázdná“ smysl: označit lze jen nezpracované
 * (pending/error), zrušit označení jen u prázdných. Hotové a zpracovávané
 * stránky ve výběru se přeskočí – jinak by hotová stránka přišla o stav `done`.
 */
export function blankToggleTargets(
  pages: readonly PageLike[],
  ids: readonly string[],
  blank: boolean,
): string[] {
  const wanted = new Set(ids);
  return pages
    .filter((p) => wanted.has(p.id) && (blank ? isProcessable(p) : p.status === 'blank'))
    .map((p) => p.id);
}

/**
 * Smaže se stránka natvrdo (DELETE), nebo se jen archivuje? Zpracovaná stránka
 * (stav `done` nebo s dokumentem) se archivuje – zaplacený výsledek se nemaže.
 */
export function isHardDelete(page: PageLike): boolean {
  return page.status !== 'done' && !page.document;
}

export interface DeletePlan<T> {
  /** Stránky k smazání (ID mimo seznam stránek, např. svazky, jsou vynechaná). */
  pages: T[];
  /** Kolik z nich se smaže natvrdo. */
  hardCount: number;
  /** Ptát se uživatele: maže se víc stránek, nebo aspoň jedna natvrdo. */
  needsConfirm: boolean;
}

export function planDelete<T extends PageLike>(
  pages: readonly T[],
  ids: readonly string[],
): DeletePlan<T> {
  const wanted = new Set(ids);
  const targets = pages.filter((p) => wanted.has(p.id));
  const hardCount = targets.filter(isHardDelete).length;
  return { pages: targets, hardCount, needsConfirm: targets.length > 1 || hardCount > 0 };
}

/**
 * Nové pořadí stránek: `order` = index. Vrací jen stránky, kterým se `order`
 * opravdu změnil (jen těm se posílá PATCH).
 */
export function changedOrders<T extends { id: string; order: number }>(
  ordered: readonly T[],
): { id: string; order: number }[] {
  const changed: { id: string; order: number }[] = [];
  ordered.forEach((p, index) => {
    if (p.order !== index) changed.push({ id: p.id, order: index });
  });
  return changed;
}

/** Přesune přetažené stránky před/za cílovou; null, když cíl v seznamu není. */
export function reorderPages<T extends { id: string }>(
  pages: readonly T[],
  draggedIds: readonly string[],
  targetId: string,
  position: 'before' | 'after',
): T[] | null {
  const draggedSet = new Set(draggedIds);
  const remaining = pages.filter((p) => !draggedSet.has(p.id));
  const dragged = pages.filter((p) => draggedSet.has(p.id));
  const targetIndex = remaining.findIndex((p) => p.id === targetId);
  if (targetIndex === -1) return null;
  const insertAt = position === 'before' ? targetIndex : targetIndex + 1;
  return [...remaining.slice(0, insertAt), ...dragged, ...remaining.slice(insertAt)];
}

/**
 * Glosář uložený u překladu jako JSON. Poškozený nebo nečekaný obsah nesmí
 * znemožnit otevření dokumentu – vrátí se `fallback` (glosář dokumentu).
 */
export function parseGlossaryJson(
  json: string | null | undefined,
  fallback: { term: string; definition: string }[],
): { term: string; definition: string }[] {
  if (!json) return fallback;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return fallback;
    return parsed.filter(
      (entry): entry is { term: string; definition: string } =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as { term?: unknown }).term === 'string' &&
        typeof (entry as { definition?: unknown }).definition === 'string',
    );
  } catch {
    return fallback;
  }
}
