/**
 * Pohyby na účtu z Fio API Bankovnictví (dokumentace „API_Bankovnictvi.pdf“,
 * verze 16. 10. 2025).
 *
 * - Adresa `https://fioapi.fio.cz/v1/rest/…` – původní `www.fio.cz/ib_api/` Fio
 *   30. 11. 2024 vypnul (přesměrovává na úvodní stránku).
 * - Jeden token smí udělat jediný dotaz za 30 s, jinak Fio vrátí 409. Limit platí
 *   pro token, tedy pro všechny uživatele dohromady – proto se výpis drží v paměti
 *   a souběžná ověření sdílejí jeden rozpracovaný dotaz.
 * - Data starší 90 dní vyžadují silnou autorizaci, jinak Fio vrátí 422.
 * - HTTP 500 podle dokumentace znamená neexistující nebo neaktivní token.
 * - Data pohybů jsou v pražském čase – v něm se počítá i okno dotazu.
 *
 * Stav je per-process (web běží jako jedna instance – stejně jako `rate-limit.ts`).
 * URL obsahuje token, proto se nikdy neloguje.
 */

const FIO_API_BASE = 'https://fioapi.fio.cz/v1/rest';
/**
 * Nejkratší interval mezi dotazy na jeden token: limit Fio je 30 s, rezerva
 * pokrývá rozdíl latencí (čas se měří před odesláním, Fio ho měří u sebe).
 */
export const FIO_MIN_INTERVAL_MS = 32_000;
/** Neplatný token Fio nechá viset – bez timeoutu by request čekal minuty. */
const FIO_TIMEOUT_MS = 20_000;
/**
 * Okno, ve kterém se hledají platby (/periods/ neposouvá zarážku účtu).
 * S rezervou pod 90 dny, za kterými Fio bez silné autorizace vrací 422.
 */
export const FIO_LOOKBACK_DAYS = 85;
const DAY_MS = 24 * 60 * 60 * 1000;

const PRAGUE_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Prague',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Datum `rrrr-mm-dd` v pražském čase (Fio datuje pohyby českým dnem). */
export function pragueDate(ms: number): string {
  return PRAGUE_DATE.format(ms);
}

export interface FioTransaction {
  /** ID pohybu (column22) – jedinečné; klíč platby bez ID pokynu (`fio-<ID pohybu>`). */
  id: string;
  /** Objem (column1) v měně účtu; příchozí platba je kladná, storno záporné. */
  amount: number;
  /** Měna (column14). */
  currency: string | null;
  /** Variabilní symbol (column5), pokud ho platba má. */
  variableSymbol: string | null;
  /** Datum pohybu (column0) jako `rrrr-mm-dd`. */
  date: string | null;
  /** ID pokynu (column17) – platba a její storno ho mají společné. */
  orderId: string | null;
}

export type FioStatementResult =
  | { ok: true; transactions: FioTransaction[] }
  | { ok: false; reason: 'rate_limited'; retryAfterSeconds: number }
  | { ok: false; reason: 'unavailable' };

interface FioDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

let cached: { at: number; transactions: FioTransaction[] } | null = null;
let lastRequestAt = Number.NEGATIVE_INFINITY;
let inFlight: Promise<FioStatementResult> | null = null;

function rateLimited(waitMs: number): FioStatementResult {
  return {
    ok: false,
    reason: 'rate_limited',
    retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
  };
}

/**
 * Pohyby za posledních {@link FIO_LOOKBACK_DAYS} dní. Do {@link FIO_MIN_INTERVAL_MS}
 * od posledního úspěšného dotazu vrací výpis z paměti; dokud se nelze zeptat znovu
 * (po chybě nebo po 409), vrací `rate_limited` s dobou čekání.
 */
export function getFioTransactions(token: string, deps: FioDeps = {}): Promise<FioStatementResult> {
  if (inFlight) return inFlight;

  const now = deps.now ?? Date.now;
  const startedAt = now();
  if (cached && startedAt - cached.at < FIO_MIN_INTERVAL_MS) {
    return Promise.resolve({ ok: true, transactions: cached.transactions });
  }
  const sinceLast = startedAt - lastRequestAt;
  if (sinceLast < FIO_MIN_INTERVAL_MS) {
    return Promise.resolve(rateLimited(FIO_MIN_INTERVAL_MS - sinceLast));
  }

  lastRequestAt = startedAt;
  const request = fetchStatement(token, startedAt, deps.fetchImpl ?? fetch, now);
  inFlight = request.finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function fetchStatement(
  token: string,
  startedAt: number,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<FioStatementResult> {
  const from = pragueDate(startedAt - FIO_LOOKBACK_DAYS * DAY_MS);
  const to = pragueDate(startedAt);
  const url = `${FIO_API_BASE}/periods/${encodeURIComponent(token)}/${from}/${to}/transactions.json`;

  let res: Response;
  try {
    res = await fetchImpl(url, {
      signal: AbortSignal.timeout(FIO_TIMEOUT_MS),
      // Přesměrování znamená špatnou adresu (stará ib_api vedla na úvodní stránku).
      redirect: 'error',
      cache: 'no-store',
    });
  } catch (err) {
    console.error(
      `[fio] Dotaz na Fio API selhal (${err instanceof Error ? err.name : 'neznámá chyba'})`,
    );
    return { ok: false, reason: 'unavailable' };
  }

  if (res.status === 409) {
    // Token mezitím použil někdo jiný (jiná aplikace se stejným tokenem?) – počkat celý interval.
    lastRequestAt = now();
    console.warn('[fio] Fio API vrátilo 409 – nedodržen interval 30 s na token');
    return rateLimited(FIO_MIN_INTERVAL_MS);
  }
  if (!res.ok) {
    const hints: Record<number, string> = {
      422: ' – okno dotazu sahá za 90 dní (data vyžadují silnou autorizaci)',
      500: ' – podle dokumentace neplatný nebo neaktivní token',
    };
    console.error(`[fio] Fio API vrátilo HTTP ${res.status}${hints[res.status] ?? ''}`);
    return { ok: false, reason: 'unavailable' };
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    console.error('[fio] Fio API nevrátilo platný JSON');
    return { ok: false, reason: 'unavailable' };
  }

  const transactions = parseFioTransactions(data);
  cached = { at: startedAt, transactions };
  return { ok: true, transactions };
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim() || null
    : null;
}

/** Datum pohybu: dokumentace uvádí `2012-07-27+02:00`, starší příklad epoch ms. */
function parseFioDate(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return pragueDate(value);
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    return match ? match[1]! : null;
  }
  return null;
}

/** Vytáhne z JSON výpisu Fio jen potřebné sloupce; neúplné pohyby přeskočí. */
export function parseFioTransactions(data: unknown): FioTransaction[] {
  const list = (data as { accountStatement?: { transactionList?: { transaction?: unknown } } })
    ?.accountStatement?.transactionList?.transaction;
  if (!Array.isArray(list)) return [];

  const result: FioTransaction[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const column = (n: number): unknown =>
      (raw as Record<string, { value?: unknown } | null | undefined>)[`column${n}`]?.value;

    const id = column(22);
    const amount = column(1);
    if ((typeof id !== 'string' && typeof id !== 'number') || typeof amount !== 'number') continue;
    if (!Number.isFinite(amount)) continue;

    result.push({
      id: String(id),
      amount,
      currency: optionalText(column(14)),
      variableSymbol: optionalText(column(5)),
      date: parseFioDate(column(0)),
      orderId: optionalText(column(17)),
    });
  }
  return result;
}

/** @internal Jen pro testy – vynuluje paměť výpisu a limit tokenu. */
export function resetFioStatementForTests(): void {
  cached = null;
  lastRequestAt = Number.NEGATIVE_INFINITY;
  inFlight = null;
}
