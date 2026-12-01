import type { FioTransaction } from './fio-statement';

/** Platba uživatele složená ze všech pohybů jednoho pokynu. */
export interface UserBankPayment {
  /** referenceId v ledgeru – `fio-<ID prvního příchozího pohybu>`. */
  referenceId: string;
  /** referenceId všech příchozích pohybů pokynu (dřívější připsání může být pod kterýmkoli). */
  referenceIds: string[];
  /** Čistý součet pokynu v haléřích (příchozí platby − storna). */
  netHalire: number;
  /** Měna, pokud ji mají všechny pohyby pokynu stejnou; jinak null. */
  currency: string | null;
  /** Datum prvního příchozího pohybu (`rrrr-mm-dd`). */
  date: string | null;
}

/** VS z výpisu (jen číslice, nejvýš 10) patří uživateli – úvodní nuly nevadí. */
export function isVariableSymbolOf(vs: string | null, variableSymbol: number): boolean {
  return vs !== null && /^\d{1,10}$/.test(vs) && Number(vs) === variableSymbol;
}

function compareMovementIds(a: FioTransaction, b: FioTransaction): number {
  return a.id.length - b.id.length || a.id.localeCompare(b.id);
}

/**
 * Příchozí platby s variabilním symbolem uživatele.
 *
 * Pohyby se stejným ID pokynu se sčítají: podle dokumentace Fio má storno příchozí
 * platby bankou jiné ID pohybu, ale stejné ID pokynu a opačné znaménko. Stornovaná
 * platba tak vyjde na nulu a nepřipíše se; opakované zaúčtování se připíše jednou.
 * Pohyb bez ID pokynu tvoří platbu sám.
 */
export function userBankPayments(
  transactions: FioTransaction[],
  variableSymbol: number,
): UserBankPayment[] {
  const groups = new Map<string, FioTransaction[]>();
  for (const tx of transactions) {
    const key = tx.orderId ? `order:${tx.orderId}` : `move:${tx.id}`;
    const group = groups.get(key);
    if (group) group.push(tx);
    else groups.set(key, [tx]);
  }

  const payments: UserBankPayment[] = [];
  for (const group of groups.values()) {
    const incoming = group.filter((tx) => tx.amount > 0).sort(compareMovementIds);
    if (!incoming.some((tx) => isVariableSymbolOf(tx.variableSymbol, variableSymbol))) continue;

    const currencies = new Set(group.map((tx) => tx.currency));
    const first = incoming[0]!;
    payments.push({
      referenceId: `fio-${first.id}`,
      referenceIds: incoming.map((tx) => `fio-${tx.id}`),
      netHalire: group.reduce((sum, tx) => sum + Math.round(tx.amount * 100), 0),
      currency: currencies.size === 1 ? first.currency : null,
      date: first.date,
    });
  }
  return payments;
}
