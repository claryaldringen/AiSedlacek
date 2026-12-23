/**
 * Oznámení „zůstatek kreditu se změnil“ mezi nesouvisejícími částmi UI.
 * Postranní panel načítá zůstatek jen při připojení; kdo kredit spotřebuje
 * (chat, retranslace, zpracování stránek) nebo dobije, zavolá
 * `notifyCreditsChanged()` a panel si zůstatek načte znovu.
 */
export const CREDITS_CHANGED_EVENT = 'credits-changed';

export function notifyCreditsChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(CREDITS_CHANGED_EVENT));
}

/** Přihlásí posluchač; vrací funkci pro odhlášení (cleanup efektu). */
export function onCreditsChanged(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(CREDITS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(CREDITS_CHANGED_EVENT, listener);
}
