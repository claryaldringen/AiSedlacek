/**
 * Kolik plateb převodem se mezi dvěma načteními přehledu zaplatilo
 * (čekající / prošlá / zrušená → zaplacená).
 *
 * Stránka dobíjení podle toho ohlásí úspěch a obnoví zůstatek i tehdy, když
 * kredit připsal webhook dřív než její vlastní ověření – to pak samo hlásí
 * „nic nového“. Platba, kterou předchozí přehled neznal, se nepočítá.
 */
export function countNewlyPaid(
  before: ReadonlyArray<{ id: string; status: string }>,
  after: ReadonlyArray<{ id: string; status: string }>,
): number {
  const previous = new Map(before.map((p) => [p.id, p.status]));
  return after.filter(
    (p) => p.status === 'paid' && previous.has(p.id) && previous.get(p.id) !== 'paid',
  ).length;
}

/**
 * Co ukázat po návratu z platby kartou (`?payment=<id>`).
 *
 * Samotný návrat nic neznamená – na tu adresu vede i odkaz „zpět“ bez
 * zaplacení a potvrzení od brány chodí se zpožděním. „Zaplaceno“ proto říká
 * jen stav ze serveru; do té doby `processing` – ale jen po dobu rychlého
 * ověřování (`verifying`). Pak `unconfirmed`: neutrální „zatím nepotvrzeno“,
 * protože uživatel platbu mohl u brány zrušit. Platba, kterou přehled
 * uživatele nezná (cizí nebo smyšlené id), nedá nic.
 */
export function cardReturnState(
  payments: ReadonlyArray<{ id: string; status: string }>,
  returnedId: string | null,
  verifying: boolean,
): 'paid' | 'processing' | 'unconfirmed' | null {
  if (!returnedId) return null;
  const payment = payments.find((p) => p.id === returnedId);
  if (!payment) return null;
  if (payment.status === 'paid') return 'paid';
  if (payment.status !== 'pending') return null;
  return verifying ? 'processing' : 'unconfirmed';
}
