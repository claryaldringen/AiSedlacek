'use client';

import { useEffect, useRef } from 'react';

/**
 * Zavření dialogu klávesou Escape. Posluchač běží ve fázi zachytávání a událost
 * dál nepustí: pole v dialozích volají `stopPropagation()` (Escape by se k běžnému
 * posluchači nedostal) a Escape nesmí zároveň zavřít panel stránky pod dialogem
 * ani zrušit výběr ve workspace.
 *
 * `active` = dialog je otevřený a zavřít ho lze (např. není rozepsaný text).
 */
export function useDialogEscape(active: boolean, onEscape: () => void): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!active) return;
    const handler = (e: KeyboardEvent): void => {
      // Escape při psaní diakritiky přes IME jen ruší kandidáta.
      if (e.key !== 'Escape' || e.isComposing) return;
      e.stopPropagation();
      onEscapeRef.current();
    };
    document.addEventListener('keydown', handler, true);
    return () => document.removeEventListener('keydown', handler, true);
  }, [active]);
}
