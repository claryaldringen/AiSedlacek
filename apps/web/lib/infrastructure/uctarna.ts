/**
 * Klient Účtárny – platebního jádra vlastníka. Účtárna jako jediná čte účet
 * v bance: aplikace si u ní založí platební požadavek, dostane variabilní
 * symbol a řetězec QR Platby a o zaplacení se dozví webhookem nebo dotazem.
 * Kontrakt: README Účtárny, sekce „API pro aplikace“.
 *
 * Jen pro server. Adresa i klíč jsou konfigurace provozovatele (ne uživatelský
 * vstup), proto se volá obyčejným `fetch`, ne přes `safeFetch` – Účtárna může
 * běžet na stejném stroji (loopback), což `safeFetch` záměrně odmítá.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

const REQUEST_TIMEOUT_MS = 10_000;
/** Odpověď Účtárny má stovky bajtů; strop chrání před nečekaně velkým tělem. */
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface UctarnaConfig {
  /** Základ adresy bez koncového lomítka, např. `https://uctarna.example.cz`. */
  baseUrl: string;
  apiKey: string;
  /**
   * Origin veřejné adresy Účtárny (`https://…`) – jen na něj smí vést odkaz na
   * platbu kartou. Bere se z `UCTARNA_PUBLIC_URL`, jinak z `UCTARNA_URL`, je-li
   * https; `null` = veřejná adresa není známá a platba kartou se nenabízí.
   */
  publicOrigin: string | null;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Konfigurace z prostředí, nebo `null`, když převod přes Účtárnu není zapnutý
 * (chybí `UCTARNA_URL` nebo `UCTARNA_API_KEY`) či je adresa nepoužitelná.
 * Nešifrované `http://` projde jen na loopback – jinam by šel klíč sítí otevřeně.
 */
export function getUctarnaConfig(): UctarnaConfig | null {
  const rawUrl = process.env.UCTARNA_URL?.trim();
  const apiKey = process.env.UCTARNA_API_KEY?.trim();
  if (!rawUrl || !apiKey) return null;

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return reportInvalidUrl();
  }
  const secure = url.protocol === 'https:';
  const localHttp = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !localHttp) return reportInvalidUrl();
  if (url.username || url.password || url.search || url.hash) return reportInvalidUrl();

  return {
    baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`,
    apiKey,
    publicOrigin: resolvePublicOrigin(secure ? url.origin : null),
  };
}

let invalidPublicUrlReported = false;

/** Veřejný origin Účtárny: `UCTARNA_PUBLIC_URL` (jen https), jinak origin API, je-li https. */
function resolvePublicOrigin(apiOrigin: string | null): string | null {
  const raw = process.env.UCTARNA_PUBLIC_URL?.trim();
  if (!raw) return apiOrigin;
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.origin;
  } catch {
    // níže
  }
  if (!invalidPublicUrlReported) {
    invalidPublicUrlReported = true;
    console.error('[uctarna] UCTARNA_PUBLIC_URL není https adresa – platba kartou se nenabízí');
  }
  return null;
}

let invalidUrlReported = false;

/** Špatně zadaná adresa by sekci převodu jen tiše skryla – jednou to říct do logu. */
function reportInvalidUrl(): null {
  if (!invalidUrlReported) {
    invalidUrlReported = true;
    console.error(
      '[uctarna] UCTARNA_URL není použitelná adresa (https://…, http jen na loopback, ' +
        'bez přihlašovacích údajů a parametrů) – platby převodem jsou vypnuté',
    );
  }
  return null;
}

/** Je dobíjení převodem zapnuté? (UI podle toho sekci zobrazí nebo skryje.) */
export function isUctarnaEnabled(): boolean {
  return getUctarnaConfig() !== null;
}

export type UctarnaErrorKind =
  /** Spojení selhalo nebo vypršel čas – výsledek volání není známý. */
  | 'unavailable'
  /** 401 – neplatný nebo zneplatněný klíč. */
  | 'unauthorized'
  /** 404 – požadavek neexistuje (nebo patří jiné aplikaci). */
  | 'not_found'
  /** 422 – Účtárna požadavek odmítla (např. zrušení uhrazené platby). */
  | 'rejected'
  /** Jiný stavový kód nebo odpověď v nečekaném tvaru. */
  | 'invalid_response';

/**
 * Chyba volání Účtárny. Zpráva nikdy neobsahuje klíč ani tělo požadavku –
 * jen druh chyby, stavový kód a (zkrácený) text chyby od Účtárny.
 */
export class UctarnaError extends Error {
  constructor(
    readonly kind: UctarnaErrorKind,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'UctarnaError';
  }
}

export type UctarnaPaymentStatus = 'pending' | 'paid' | 'expired' | 'cancelled';

export interface UctarnaPayer {
  /** Převodem na účet, nebo kartou na platební stránce Účtárny. */
  method: 'bank' | 'card';
  account: string | null;
  name: string | null;
  /** Označení platby, např. `fio:27123456789` nebo `stripe:pi_…`. */
  transactionId: string;
  bookedOn: string;
  /** Platba kartou v testovacím režimu brány – nejsou za ní skutečné peníze. */
  test: boolean;
}

export interface UctarnaPaymentRequest {
  id: string;
  reference: string;
  status: UctarnaPaymentStatus;
  /** Požadovaná částka v haléřích. */
  amountHalere: number;
  currency: string;
  variableSymbol: string;
  expiresAt: Date | null;
  paidAt: Date | null;
  /** Kolik skutečně přišlo (haléře); `null`, dokud není uhrazeno převodem. */
  paidAmountHalere: number | null;
  /** Součet vratek platby kartou (haléře); 0, když se nic nevracelo. */
  refundedAmountHalere: number;
  payer: UctarnaPayer | null;
  metadata: Record<string, unknown>;
  payment: {
    account: string;
    iban: string;
    spayd: string;
    /**
     * Odkaz na platbu kartou tak, jak ho Účtárna poslala – neověřený. Uživateli
     * se smí dát jen přes `trustedCardUrl`. `null` = karta není zapnutá.
     */
    cardUrl: string | null;
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: readonly string[] = ['pending', 'paid', 'expired', 'cancelled'];
/** SPAYD se vkládá do QR kódu – delší řetězec by Účtárna poslat neměla. */
const MAX_SPAYD_LENGTH = 512;
const MAX_CARD_URL_LENGTH = 500;

let untrustedCardUrlReported = false;

/**
 * Odkaz na platbu kartou, na který je bezpečné uživatele poslat: https, na
 * veřejném originu Účtárny z konfigurace a přesně cesta platby tohoto požadavku
 * (`…/platba/<id>/karta`). Cokoli jiného z odpovědi se zahodí – prohlížeč se
 * nepřesměrovává na adresu, kterou neurčil provozovatel.
 */
export function trustedCardUrl(
  config: UctarnaConfig,
  request: Pick<UctarnaPaymentRequest, 'id' | 'payment'>,
): string | null {
  const raw = request.payment.cardUrl;
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return reportUntrustedCardUrl();
  }
  const trusted =
    config.publicOrigin !== null &&
    url.protocol === 'https:' &&
    url.origin === config.publicOrigin &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname.endsWith(`/platba/${request.id.toLowerCase()}/karta`);
  return trusted ? url.toString() : reportUntrustedCardUrl();
}

function reportUntrustedCardUrl(): null {
  if (!untrustedCardUrlReported) {
    untrustedCardUrlReported = true;
    console.error(
      '[uctarna] Odkaz na platbu kartou z Účtárny nevede na její veřejnou adresu ' +
        '(UCTARNA_PUBLIC_URL / UCTARNA_URL) – platba kartou se nenabízí',
    );
  }
  return null;
}

export function isUctarnaId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Částka v Kč jako desetinný řetězec („199.00“) → haléře; cokoli jiného `null`. */
export function parseCzkAmount(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{1,9}\.\d{2}$/.test(value)) return null;
  const [whole = '', fraction = ''] = value.split('.');
  return Number(whole) * 100 + Number(fraction);
}

/** Haléře → desetinný řetězec pro API („500.00“). */
export function formatCzkAmount(halere: number): string {
  return `${Math.floor(halere / 100)}.${String(halere % 100).padStart(2, '0')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 200) : null;
}

function optionalDate(value: unknown): Date | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Ověří tvar odpovědi Účtárny a převede ji na typovaný objekt. Vrátí `null`,
 * když něco podstatného chybí nebo nesedí – s takovou odpovědí se nepracuje.
 */
export function parsePaymentRequest(value: unknown): UctarnaPaymentRequest | null {
  if (!isRecord(value)) return null;
  const { id, reference, status, currency, variableSymbol, payment } = value;
  if (!isUctarnaId(id)) return null;
  if (typeof reference !== 'string' || reference.length === 0) return null;
  if (typeof status !== 'string' || !STATUSES.includes(status)) return null;
  if (typeof currency !== 'string') return null;
  if (typeof variableSymbol !== 'string' || !/^\d{1,10}$/.test(variableSymbol)) return null;

  const amountHalere = parseCzkAmount(value.amount);
  if (amountHalere === null || amountHalere <= 0) return null;

  const paidAmountHalere =
    value.paidAmount === null || value.paidAmount === undefined
      ? null
      : parseCzkAmount(value.paidAmount);
  if (value.paidAmount !== null && value.paidAmount !== undefined && paidAmountHalere === null) {
    return null;
  }

  // Starší Účtárna pole neposílá – bez něj se nic nevracelo.
  const refundedAmountHalere =
    value.refundedAmount === null || value.refundedAmount === undefined
      ? 0
      : parseCzkAmount(value.refundedAmount);
  if (refundedAmountHalere === null) return null;

  const expiresAt = optionalDate(value.expiresAt);
  const paidAt = optionalDate(value.paidAt);
  if (expiresAt === undefined || paidAt === undefined) return null;

  if (!isRecord(payment)) return null;
  const { account, iban, spayd } = payment;
  if (typeof account !== 'string' || account.length === 0 || account.length > 64) return null;
  if (typeof iban !== 'string' || iban.length === 0 || iban.length > 64) return null;
  if (typeof spayd !== 'string' || !spayd.startsWith('SPD*') || spayd.length > MAX_SPAYD_LENGTH) {
    return null;
  }

  let payer: UctarnaPayer | null = null;
  if (isRecord(value.payer)) {
    const { transactionId, bookedOn, method, test } = value.payer;
    if (typeof transactionId !== 'string' || typeof bookedOn !== 'string') return null;
    // `method` přibyl s platbou kartou; starší Účtárna zná jen převod.
    if (method !== undefined && method !== 'bank' && method !== 'card') return null;
    // `test` chodí jen u testovací platby; cokoli jiného než chybějící/boolean
    // je nečekaný tvar – takovou odpověď raději nezpracovat než připsat kredit.
    if (test !== undefined && typeof test !== 'boolean') return null;
    payer = {
      method: method ?? 'bank',
      test: test === true,
      account: optionalText(value.payer.account),
      name: optionalText(value.payer.name),
      transactionId: transactionId.slice(0, 200),
      bookedOn: bookedOn.slice(0, 32),
    };
  }

  return {
    id,
    reference,
    status: status as UctarnaPaymentStatus,
    amountHalere,
    currency,
    variableSymbol,
    expiresAt,
    paidAt,
    paidAmountHalere,
    refundedAmountHalere,
    payer,
    metadata: isRecord(value.metadata) ? value.metadata : {},
    payment: {
      account,
      iban,
      spayd,
      cardUrl:
        typeof payment.cardUrl === 'string' && payment.cardUrl.length <= MAX_CARD_URL_LENGTH
          ? payment.cardUrl
          : null,
    },
  };
}

async function readLimitedText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new UctarnaError('invalid_response', 'Odpověď Účtárny je příliš velká');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function call(
  config: UctarnaConfig,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; payload: unknown }> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      // Přesměrování by klíč poslalo na jinou adresu, než kterou nastavil provozovatel.
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    text = await readLimitedText(response);
  } catch (err) {
    if (err instanceof UctarnaError) throw err;
    // Jen název chyby (TimeoutError, TypeError…) – žádné hlavičky ani adresa s daty.
    const name = err instanceof Error ? err.name : 'Error';
    throw new UctarnaError('unavailable', `Účtárna neodpovídá (${name})`);
  }

  let payload: unknown = null;
  if (text.length > 0) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = null;
    }
  }

  if (response.status >= 200 && response.status < 300) {
    return { status: response.status, payload };
  }

  const detail =
    isRecord(payload) && typeof payload.error === 'string' ? payload.error.slice(0, 200) : '';
  const kind: UctarnaErrorKind =
    response.status === 401 || response.status === 403
      ? 'unauthorized'
      : response.status === 404
        ? 'not_found'
        : response.status === 422
          ? 'rejected'
          : response.status >= 500
            ? 'unavailable'
            : 'invalid_response';
  throw new UctarnaError(
    kind,
    `Účtárna vrátila HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
    response.status,
  );
}

function expectPaymentRequest(payload: unknown): UctarnaPaymentRequest {
  const parsed = parsePaymentRequest(payload);
  if (!parsed)
    throw new UctarnaError('invalid_response', 'Účtárna vrátila odpověď v nečekaném tvaru');
  return parsed;
}

export interface CreatePaymentRequestInput {
  /** Označení požadavku na naší straně; opakované volání vrátí tentýž požadavek. */
  reference: string;
  amountHalere: number;
  description: string;
  expiresAt: Date;
  /** Kam se zákazník vrátí po platbě kartou (https; Účtárna jinou adresu odmítne). */
  returnUrl?: string;
  metadata: Record<string, string | number>;
}

/** Založí platební požadavek (idempotentně podle `reference`). */
export async function createPaymentRequest(
  config: UctarnaConfig,
  input: CreatePaymentRequestInput,
): Promise<UctarnaPaymentRequest> {
  const { payload } = await call(config, 'POST', '/api/v1/payment-requests', {
    reference: input.reference,
    amount: formatCzkAmount(input.amountHalere),
    currency: 'CZK',
    description: input.description,
    expiresAt: input.expiresAt.toISOString(),
    ...(input.returnUrl ? { returnUrl: input.returnUrl } : {}),
    metadata: input.metadata,
  });
  return expectPaymentRequest(payload);
}

/** Aktuální stav požadavku – jediný zdroj pravdy o zaplacení. */
export async function getPaymentRequest(
  config: UctarnaConfig,
  id: string,
): Promise<UctarnaPaymentRequest> {
  if (!isUctarnaId(id)) throw new UctarnaError('not_found', 'Neplatné id požadavku');
  const { payload } = await call(config, 'GET', `/api/v1/payment-requests/${id}`);
  return expectPaymentRequest(payload);
}

/** Zruší nezaplacený požadavek; u uhrazeného Účtárna vrátí 422 (`rejected`). */
export async function cancelPaymentRequest(
  config: UctarnaConfig,
  id: string,
): Promise<UctarnaPaymentRequest> {
  if (!isUctarnaId(id)) throw new UctarnaError('not_found', 'Neplatné id požadavku');
  const { payload } = await call(config, 'POST', `/api/v1/payment-requests/${id}/cancel`);
  return expectPaymentRequest(payload);
}

/**
 * Ověří podpis webhooku: `X-Uctarna-Signature: sha256=<HMAC-SHA256 syrového těla>`.
 * Porovnání v konstantním čase; chybějící nebo jinak dlouhý podpis je neplatný.
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string,
): boolean {
  if (!signatureHeader || !secret) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!match) return false;
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest();
  const given = Buffer.from(match[1]!, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
