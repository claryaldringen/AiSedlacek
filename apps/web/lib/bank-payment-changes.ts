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
