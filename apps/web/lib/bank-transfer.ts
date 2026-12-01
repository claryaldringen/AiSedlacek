/**
 * Dobíjení kreditu bankovním převodem na účet u Fio banky.
 *
 * Jediné místo s údaji o účtu – zobrazení v UI i QR Platba berou čísla odsud.
 * Platby páruje `POST /api/billing/fio-check` podle variabilního symbolu uživatele.
 */
export const BANK_ACCOUNT = {
  /** Číslo účtu v tuzemském formátu (zobrazuje se v UI). */
  number: '2803462929/2010',
  iban: 'CZ3920100000002803462929',
  bic: 'FIOBCZPP',
} as const;

/**
 * Nejvyšší částka v QR Platbě. Kredit za převod se zapisuje do Int sloupce
 * ledgeru (při 20 000 kreditech za 1 Kč přeteče nad ~107 000 Kč) – větší
 * převod se automaticky nepřipíše a řeší se ručně.
 */
export const MAX_QR_AMOUNT_CZK = 100_000;
/** Variabilní symbol má nejvýš 10 číslic. */
const MAX_VARIABLE_SYMBOL = 9_999_999_999;
/** Pole MSG (zpráva pro příjemce) má podle normy nejvýš 60 znaků. */
const MAX_MESSAGE_LENGTH = 60;

/**
 * Text QR Platby (SPAYD 1.0, norma České bankovní asociace) pro převod v korunách.
 *
 * Formát čtou české bankovní aplikace. Vrátí `null` pro částku nebo symbol,
 * které do QR Platby nepatří (nula, záporné, necelé nebo příliš velké číslo).
 */
export function buildSpayd(input: {
  amountCzk: number;
  variableSymbol: number;
  message: string;
}): string | null {
  const { amountCzk, variableSymbol, message } = input;
  if (!Number.isInteger(amountCzk) || amountCzk <= 0 || amountCzk > MAX_QR_AMOUNT_CZK) {
    return null;
  }
  if (
    !Number.isInteger(variableSymbol) ||
    variableSymbol <= 0 ||
    variableSymbol > MAX_VARIABLE_SYMBOL
  ) {
    return null;
  }

  // „*“ odděluje pole SPAYD, ve zprávě proto být nesmí.
  const msg = Array.from(message.replaceAll('*', '').trim())
    .slice(0, MAX_MESSAGE_LENGTH)
    .join('')
    .trim();

  return [
    'SPD*1.0',
    `ACC:${BANK_ACCOUNT.iban}+${BANK_ACCOUNT.bic}`,
    `AM:${amountCzk}.00`,
    'CC:CZK',
    `X-VS:${variableSymbol}`,
    ...(msg ? [`MSG:${msg}`] : []),
  ].join('*');
}
