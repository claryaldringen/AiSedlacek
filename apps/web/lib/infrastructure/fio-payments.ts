import type { FioTransaction } from './fio-statement';

/** Platba uživatele složená ze všech pohybů jednoho pokynu. */
export interface UserBankPayment {
  /**
   * referenceId v ledgeru – stabilní klíč platby: `fio-pokyn-<ID pokynu>`,
   * u pohybu bez pokynu `fio-<ID pohybu>`. Nezávisí na tom, které pohyby pokynu
   * jsou zrovna v okně výpisu.
   */
  referenceId: string;
  /** Klíče, pod kterými už platba v ledgeru může být (klíč pokynu i ID pohybů). */
  referenceIds: string[];
  /** Čistý součet pokynu v haléřích (příchozí platby − storna). */
  netHalire: number;
  /**
   * Největší jednotlivý příchozí pohyb pokynu v haléřích. Víc příchozích pohybů
   * jednoho pokynu je podle Fio duplicitní zaúčtování, které banka stornuje –
   * připsat se smí nejvýš tohle.
   */
  maxIncomingHalire: number;
  /** Měna, pokud ji mají všechny pohyby pokynu stejnou; jinak null. */
  currency: string | null;
  /** Datum prvního příchozího pohybu (`rrrr-mm-dd`). */
  date: string | null;
  /** Pokyn má i příchozí pohyb s jiným VS – nepatří celý uživateli, řešit ručně. */
  mixedVariableSymbols: boolean;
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
 * Pohyby se stejným ID pokynu se sčítají: podle dokumentace Fio je ID pokynu
 * číslo příkazu v bankovním systému a sdílí ho pohyby jednoho příkazu – storno
 * příchozí platby bankou má jiné ID pohybu, ale stejné ID pokynu a opačné
 * znaménko. Stornovaná platba tak vyjde na nulu a nepřipíše se. Pohyb bez ID
 * pokynu tvoří platbu sám.
 */
export function userBankPayments(
  transactions: FioTransaction[],
  variableSymbol: number,
): UserBankPayment[] {
  const groups = new Map<string, FioTransaction[]>();
  for (const tx of transactions) {
    const key = tx.orderId ? `fio-pokyn-${tx.orderId}` : `fio-${tx.id}`;
    const group = groups.get(key);
    if (group) group.push(tx);
    else groups.set(key, [tx]);
  }

  const payments: UserBankPayment[] = [];
  for (const [key, group] of groups) {
    const incoming = group.filter((tx) => tx.amount > 0).sort(compareMovementIds);
    if (!incoming.some((tx) => isVariableSymbolOf(tx.variableSymbol, variableSymbol))) continue;

    const currencies = new Set(group.map((tx) => tx.currency));
    const first = incoming[0]!;
    payments.push({
      referenceId: key,
      referenceIds: [...new Set([key, ...incoming.map((tx) => `fio-${tx.id}`)])],
      netHalire: group.reduce((sum, tx) => sum + Math.round(tx.amount * 100), 0),
      maxIncomingHalire: Math.max(...incoming.map((tx) => Math.round(tx.amount * 100))),
      currency: currencies.size === 1 ? first.currency : null,
      date: first.date,
      mixedVariableSymbols: incoming.some(
        (tx) =>
          tx.variableSymbol !== null && !isVariableSymbolOf(tx.variableSymbol, variableSymbol),
      ),
    });
  }
  return payments;
}

/**
 * Platby k ručnímu řešení zůstávají ve výpisu až 85 dní a ověření běží i při
 * každém otevření stránky – každou hlásit jen jednou za běh procesu, ať log
 * (`grep '[fio]'`) neplní opakování už vyřešených případů.
 */
const reported = new Set<string>();
const MAX_REPORTED = 10_000;

export function reportOnce(key: string, log: () => void): void {
  if (reported.has(key)) return;
  if (reported.size >= MAX_REPORTED) reported.clear();
  reported.add(key);
  log();
}

/** @internal Jen pro testy. */
export function resetFioReportsForTests(): void {
  reported.clear();
}
