/**
 * Dobíjení kreditu přes Účtárnu – převodem / QR platbou nebo kartou.
 *
 * Každé dobití je jeden platební požadavek v Účtárně s vlastním variabilním
 * symbolem; lokální `PaymentRequest` drží jeho id, vlastníka a údaje k platbě
 * (včetně ověřeného odkazu na platbu kartou). Zaplatit ho jde kterýmkoli způsobem.
 * Kredit se připisuje jen tady (`syncPaymentRequest`) a vždy až podle stavu
 * přečteného dotazem do Účtárny – webhook je jen podnět k ověření.
 */

import type { PaymentRequest } from '@prisma/client';
import { prisma } from '@/lib/infrastructure/db';
import { createTransaction, czkToTokens } from '@/lib/infrastructure/billing';
import {
  getPaymentRequest,
  trustedCardUrl,
  UctarnaError,
  type UctarnaConfig,
  type UctarnaPaymentRequest,
} from '@/lib/infrastructure/uctarna';

/** Meze jednoho dobití převodem v celých Kč – stejné jako u platby kartou. */
export const BANK_TOPUP_MIN_CZK = 100;
export const BANK_TOPUP_MAX_CZK = 10_000;

/**
 * Platnost požadavku. Převod z jiné banky dorazí do druhého pracovního dne;
 * týden nechává rezervu na svátky. Účtárna spáruje i platbu došlou po vypršení
 * (peníze dorazily), takže lhůta jen uklízí nezaplacené požadavky.
 */
export const PAYMENT_VALIDITY_MS = 7 * 24 * 60 * 60 * 1000;

/** Kolik nezaplacených platných požadavků smí mít uživatel současně. */
export const MAX_OPEN_REQUESTS = 3;

/** Prefix `reference` – podle něj jsou naše požadavky v Účtárně poznat. */
export const REFERENCE_PREFIX = 'aisedlacek-topup-';

/** Jak dlouho po založení se ještě na vyžádání ověřují zrušené a prošlé požadavky. */
const LATE_CHECK_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
/** Zrušený nebo prošlý požadavek se na vyžádání ověřuje nejvýš jednou za tuto dobu. */
const LATE_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_LATE_CHECKS = 5;
const MAX_PENDING_CHECKS = 10;
/**
 * Celkový čas jednoho ověření na vyžádání. Stránka se ptá každých 20 s –
 * pomalá Účtárna (timeout 10 s na dotaz) nesmí nechat ověření běžet přes sebe.
 */
const CHECK_TIME_BUDGET_MS = 15_000;
/** Kolik uzavřených požadavků se vrací v přehledu. */
const LISTED_CLOSED_REQUESTS = 5;

/** `TokenTransaction.amount` je Int (int4) – větší kredit nejde zapsat. */
const MAX_LEDGER_AMOUNT = 2_147_483_647;

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Adresa, kam Účtárna (resp. Stripe) vrátí uživatele po platbě kartou: stránka
 * dobíjení v jeho jazyce s id platby. Skládá se z konfigurace serveru
 * (`NEXTAUTH_URL`), nikdy z hlavičky Host. Účtárna bere jen https (http jen
 * lokálně) – s jinou adresou se `returnUrl` neposílá a po platbě zůstane
 * uživatel na stránce Účtárny.
 */
export function buildReturnUrl(locale: string, paymentId: string): string | undefined {
  let base: URL;
  try {
    base = new URL((process.env.NEXTAUTH_URL ?? '').trim());
  } catch {
    return undefined;
  }
  const allowed =
    base.protocol === 'https:' ||
    (base.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(base.hostname));
  if (!allowed) return undefined;
  return `${base.origin}/${locale}/workspace/billing?payment=${encodeURIComponent(paymentId)}`;
}

/** Klíč idempotence v ledgeru – stabilní podle id požadavku v Účtárně. */
export function ledgerReferenceId(uctarnaId: string): string {
  return `uctarna-${uctarnaId}`;
}

function formatHalere(halere: number): string {
  return halere % 100 === 0 ? String(halere / 100) : (halere / 100).toFixed(2);
}

/**
 * `manual` je jen lokální stav: Účtárna hlásí zaplaceno, ale kredit nejde
 * připsat automaticky (testovací platba, vratka před připsáním, nesoulad
 * s lokálním záznamem). Takový požadavek už není „čekající“ – neukazuje QR,
 * nepočítá se do stropu a ověřuje se jen občas.
 */
export type PaymentStatus = 'pending' | 'paid' | 'expired' | 'cancelled' | 'manual';

/** Požadavek tak, jak ho vidí prohlížeč (bez interních polí a id z Účtárny). */
export interface PaymentRequestView {
  id: string;
  status: PaymentStatus;
  /** Požadovaná částka v haléřích. */
  amountCzk: number;
  /** Skutečně zaplacená částka v haléřích (jen u zaplaceného). */
  paidAmountCzk: number | null;
  variableSymbol: string;
  account: string;
  iban: string;
  /** Řetězec QR Platby – jen u čekajícího požadavku. */
  spayd: string | null;
  /** Odkaz na platbu kartou (ověřený při uložení) – jen u čekajícího; `null` = bez karty. */
  cardUrl: string | null;
  expiresAt: string;
  createdAt: string;
  paidAt: string | null;
}

/**
 * Stav pro zobrazení: čekající požadavek po lhůtě se ukazuje jako prošlý,
 * i když to Účtárna ještě nepotvrdila (uklízí po minutách).
 */
export function effectiveStatus(
  request: Pick<PaymentRequest, 'status' | 'expiresAt'>,
  now = new Date(),
): PaymentStatus {
  if (request.status === 'pending' && request.expiresAt <= now) return 'expired';
  return request.status as PaymentStatus;
}

export function toView(request: PaymentRequest, now = new Date()): PaymentRequestView {
  const status = effectiveStatus(request, now);
  return {
    id: request.id,
    status,
    amountCzk: request.amountCzk,
    paidAmountCzk: request.paidAmountCzk,
    variableSymbol: request.variableSymbol,
    account: request.account,
    iban: request.iban,
    spayd: status === 'pending' ? request.spayd : null,
    cardUrl: status === 'pending' ? request.cardUrl : null,
    expiresAt: request.expiresAt.toISOString(),
    createdAt: request.createdAt.toISOString(),
    paidAt: request.paidAt?.toISOString() ?? null,
  };
}

/** Přehled pro stránku dobíjení: všechny čekající + několik posledních uzavřených. */
export async function listPaymentRequests(
  userId: string,
  now = new Date(),
): Promise<PaymentRequestView[]> {
  const [open, closed] = await Promise.all([
    prisma.paymentRequest.findMany({
      where: { userId, status: 'pending', expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
      take: MAX_PENDING_CHECKS,
    }),
    prisma.paymentRequest.findMany({
      where: { userId, NOT: { status: 'pending', expiresAt: { gt: now } } },
      orderBy: { createdAt: 'desc' },
      take: LISTED_CLOSED_REQUESTS,
    }),
  ]);
  return [...open, ...closed].map((request) => toView(request, now));
}

export type SyncOutcome =
  /** Kredit se touto synchronizací připsal. */
  | 'credited'
  /** Zaplaceno a připsáno už dřív (opakovaný webhook, souběžné ověření). */
  | 'already_credited'
  /** Nezaplaceno – lokální stav odpovídá Účtárně. */
  | 'unpaid'
  /** Zaplaceno, ale automaticky připsat nejde – čeká na ruční dořešení (viz log). */
  | 'manual';

export interface SyncResult {
  outcome: SyncOutcome;
  request: PaymentRequest;
}

function describeMismatch(local: PaymentRequest, remote: UctarnaPaymentRequest): string | null {
  if (remote.id !== local.uctarnaId) return 'jiné id požadavku';
  if (remote.reference !== local.reference) return 'jiná reference';
  if (remote.currency !== 'CZK') return `měna ${remote.currency}`;
  if (remote.metadata.userId !== local.userId) return 'jiný uživatel v metadatech';
  return null;
}

/**
 * Přečte stav požadavku z Účtárny, podle něj upraví lokální záznam a u
 * zaplaceného připíše kredit. Bezpečné volat opakovaně a souběžně: ledger
 * drží `@@unique([userId, referenceId])`, takže druhé připsání neprojde.
 *
 * Připisuje se skutečně zaplacená částka (`paidAmount`), uživateli z lokálního
 * záznamu – ne podle obsahu webhooku. Zaplaceno je zaplaceno i u požadavku,
 * který mezitím vypršel nebo ho uživatel zrušil (Účtárna takovou platbu páruje
 * sama po lhůtě, resp. ručně po zrušení).
 *
 * @throws UctarnaError když Účtárna neodpoví nebo vrátí chybu
 */
export async function syncPaymentRequest(
  config: UctarnaConfig,
  local: PaymentRequest,
): Promise<SyncResult> {
  const remote = await getPaymentRequest(config, local.uctarnaId);
  const now = new Date();

  const mismatch = describeMismatch(local, remote);
  if (mismatch) {
    console.error(
      `[uctarna] Požadavek ${local.uctarnaId} (uživatel ${local.userId}) nesedí s lokálním ` +
        `záznamem: ${mismatch} – nepřipisuje se, vyřešit ručně`,
    );
    return { outcome: 'manual', request: await markManual(local, now) };
  }

  if (remote.refundedAmountHalere > 0) {
    // Vratka platby kartou (ve Stripe Účtárny). Kredit se automaticky neodebírá
    // (mohl být utracen a zůstatek nesmí do minusu) – jen stopa k ručnímu dořešení.
    console.warn(
      `[uctarna] Platba ${local.uctarnaId} (uživatel ${local.userId}) byla vrácena: ` +
        `${formatHalere(remote.refundedAmountHalere)} Kč z ` +
        `${formatHalere(remote.paidAmountHalere ?? 0)} Kč – kredit zkontrolovat ručně`,
    );
  }

  if (remote.status !== 'paid') {
    if (local.status === 'paid') {
      // Nemá nastat – uhrazený požadavek Účtárna zpět neotevírá. Kredit se neodebírá.
      console.error(
        `[uctarna] Požadavek ${local.uctarnaId} je lokálně zaplacený, v Účtárně ` +
          `„${remote.status}“ – zkontrolovat ručně`,
      );
      return { outcome: 'already_credited', request: local };
    }
    // Podmíněně: souběžný běh mohl platbu mezitím připsat (tento běh četl stav
    // z Účtárny ještě před spárováním) – připsaný záznam se zpět nepřepisuje.
    // „pending“ z Účtárny smí potvrdit jen lokální „pending“: opožděný zápis by
    // jinak vrátil mezi čekající požadavek, který uživatel mezitím zrušil.
    const updated = await prisma.paymentRequest.updateMany({
      where: {
        id: local.id,
        creditedAt: null,
        status: remote.status === 'pending' ? 'pending' : { not: 'paid' },
      },
      // Odkaz na kartu se může změnit (karta v Účtárně zapnutá až později).
      data: { status: remote.status, cardUrl: trustedCardUrl(config, remote), lastCheckedAt: now },
    });
    const request = (await prisma.paymentRequest.findUnique({ where: { id: local.id } })) ?? local;
    if (updated.count === 0 && request.creditedAt) {
      return { outcome: 'already_credited', request };
    }
    return { outcome: 'unpaid', request };
  }

  const paid = remote.paidAmountHalere;
  if (paid === null || paid <= 0) {
    // Uhrazeno bez pohybu na účtu (bez `paidAmount`) – není podle čeho připsat.
    console.error(
      `[uctarna] Požadavek ${local.uctarnaId} (uživatel ${local.userId}) je zaplacený, ` +
        'ale bez zaplacené částky – připsat ručně',
    );
    return { outcome: 'manual', request: await markManual(local, now) };
  }

  if (local.creditedAt) {
    if (local.paidAmountCzk !== paid) {
      console.error(
        `[uctarna] Požadavek ${local.uctarnaId} (uživatel ${local.userId}): připsáno ` +
          `${formatHalere(local.paidAmountCzk ?? 0)} Kč, Účtárna teď hlásí ` +
          `${formatHalere(paid)} Kč – vyřešit ručně`,
      );
    }
    if (local.status !== 'paid') {
      // Připsáno, ale stav zůstal jiný (starší souběh, zrušení) – dorovnat.
      const request = await prisma.paymentRequest.update({
        where: { id: local.id },
        data: { status: 'paid', lastCheckedAt: now },
      });
      return { outcome: 'already_credited', request };
    }
    return { outcome: 'already_credited', request: local };
  }

  if (remote.payer?.test) {
    // Testovací režim platební brány – žádné skutečné peníze, nic se nepřipisuje.
    console.error(
      `[uctarna] Požadavek ${local.uctarnaId} (uživatel ${local.userId}) je zaplacený ` +
        `testovací platbou (${formatHalere(paid)} Kč) – nepřipisuje se`,
    );
    return { outcome: 'manual', request: await markManual(local, now) };
  }

  if (remote.refundedAmountHalere > 0) {
    // Vráceno dřív, než se stihlo připsat – připsání nechat na ručním rozhodnutí.
    console.error(
      `[uctarna] Požadavek ${local.uctarnaId} (uživatel ${local.userId}) má vratku ještě ` +
        'před připsáním kreditu – nepřipisuje se, vyřešit ručně',
    );
    return { outcome: 'manual', request: await markManual(local, now) };
  }

  const tokens = czkToTokens(paid);
  if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > MAX_LEDGER_AMOUNT) {
    console.error(
      `[uctarna] Platba ${local.uctarnaId} (${formatHalere(paid)} Kč, uživatel ${local.userId}) ` +
        'je mimo rozsah ledgeru – připsat ručně',
    );
    return { outcome: 'manual', request: await markManual(local, now) };
  }

  if (paid !== local.amountCzk) {
    console.warn(
      `[uctarna] Platba ${local.uctarnaId} (uživatel ${local.userId}): požadováno ` +
        `${formatHalere(local.amountCzk)} Kč, zaplaceno ${formatHalere(paid)} Kč ` +
        '(ruční spárování v Účtárně) – připisuje se zaplacená částka',
    );
  }
  if (local.status === 'cancelled' || local.status === 'expired') {
    console.warn(
      `[uctarna] Platba ${local.uctarnaId} (uživatel ${local.userId}) dorazila na požadavek ` +
        `ve stavu „${local.status}“ – připisuje se`,
    );
  }

  const byCard = remote.payer?.method === 'card';
  // Idempotentní: při opakování vrátí existující záznam a nic nepřipíše.
  await createTransaction({
    userId: local.userId,
    // Typ a popis jako dřív u přímého Stripe / převodu – historie v UI je čte stejně
    // („Karta“ / „Převod“). Idempotenci drží referenceId, ne typ.
    type: byCard ? 'topup_stripe' : 'topup_bank',
    amount: tokens,
    amountCzk: paid,
    description: byCard
      ? `Dobití kartou: ${formatHalere(paid)} Kč`
      : `Bankovní převod: ${formatHalere(paid)} Kč`,
    referenceId: ledgerReferenceId(local.uctarnaId),
  });

  // „Připsáno touto synchronizací“ = kdo první označil záznam; souběžný běh
  // (webhook × ověření ze stránky) tak platbu nenahlásí dvakrát.
  const marked = await prisma.paymentRequest.updateMany({
    where: { id: local.id, creditedAt: null },
    data: {
      status: 'paid',
      paidAmountCzk: paid,
      paidAt: remote.paidAt ?? now,
      creditedAt: now,
      lastCheckedAt: now,
    },
  });
  const request = (await prisma.paymentRequest.findUnique({ where: { id: local.id } })) ?? local;
  if (marked.count === 1) {
    console.log(
      `[uctarna] Připsáno ${tokens} kreditů za ${formatHalere(paid)} Kč ` +
        `(požadavek ${local.uctarnaId}, uživatel ${local.userId})`,
    );
    return { outcome: 'credited', request };
  }
  return { outcome: 'already_credited', request };
}

/**
 * Označí dosud nepřipsaný požadavek jako „řeší se ručně“. Další ověření ho
 * může z tohoto stavu dostat (např. Účtárna doplní částku) – připsání se
 * řídí jen tím, co vrátí Účtárna, ne lokálním stavem.
 */
async function markManual(local: PaymentRequest, now: Date): Promise<PaymentRequest> {
  await prisma.paymentRequest.updateMany({
    where: { id: local.id, creditedAt: null },
    data: { status: 'manual', lastCheckedAt: now },
  });
  return (await prisma.paymentRequest.findUnique({ where: { id: local.id } })) ?? local;
}

function touch(local: PaymentRequest, now: Date): Promise<PaymentRequest> {
  return prisma.paymentRequest.update({ where: { id: local.id }, data: { lastCheckedAt: now } });
}

export interface CheckSummary {
  /** Kolik plateb se tímto ověřením připsalo. */
  credited: number;
  /** Kolik požadavků se nepodařilo ověřit (Účtárna neodpověděla). */
  failed: number;
}

/**
 * Ověření na vyžádání (tlačítko, otevření stránky) – pro případ nedoručeného
 * webhooku. Projde čekající požadavky uživatele a občas i nedávno zrušené
 * a prošlé (platba mohla dorazit po lhůtě). Počet dotazů do Účtárny je shora
 * omezený, chyba u jednoho požadavku nezastaví ostatní.
 */
export async function checkUserPayments(
  config: UctarnaConfig,
  userId: string,
): Promise<CheckSummary> {
  const now = new Date();
  const [pending, late] = await Promise.all([
    prisma.paymentRequest.findMany({
      where: { userId, status: 'pending', expiresAt: { gt: now } },
      // Nejdéle neověřené napřed: když ověření utne časový strop, příště se
      // začne těmi, na které se nedostalo.
      orderBy: { lastCheckedAt: { sort: 'asc', nulls: 'first' } },
      take: MAX_PENDING_CHECKS,
    }),
    // Zrušené, prošlé a ručně řešené – a také „pending“ po lhůtě: požadavek, který nejde ověřit
    // (404, nesoulad, zaplaceno bez částky), by jinak zůstal čekající navždy
    // a ověřoval se při každém dotazu. Všechny jen občas a jen v okně.
    prisma.paymentRequest.findMany({
      where: {
        userId,
        createdAt: { gt: new Date(now.getTime() - LATE_CHECK_WINDOW_MS) },
        AND: [
          {
            OR: [
              { status: { in: ['expired', 'cancelled', 'manual'] } },
              { status: 'pending', expiresAt: { lte: now } },
            ],
          },
          {
            OR: [
              { lastCheckedAt: null },
              { lastCheckedAt: { lt: new Date(now.getTime() - LATE_CHECK_INTERVAL_MS) } },
            ],
          },
        ],
      },
      orderBy: { lastCheckedAt: { sort: 'asc', nulls: 'first' } },
      take: MAX_LATE_CHECKS,
    }),
  ]);

  const summary: CheckSummary = { credited: 0, failed: 0 };
  const startedAt = Date.now();
  for (const request of [...pending, ...late]) {
    if (Date.now() - startedAt > CHECK_TIME_BUDGET_MS) {
      // Zbytek se ověří příště (nebo webhookem) – výsledek je neúplný.
      summary.failed++;
      break;
    }
    try {
      const result = await syncPaymentRequest(config, request);
      if (result.outcome === 'credited') summary.credited++;
    } catch (err) {
      summary.failed++;
      logSyncError(request.uctarnaId, err);
      // Účtárna požadavek nezná – zaznamenat pokus, ať se po lhůtě ptáme jen občas.
      if (err instanceof UctarnaError && err.kind === 'not_found') {
        await touch(request, new Date()).catch(() => undefined);
      }
      // Účtárna neodpovídá – další dotazy by jen čekaly na timeout.
      if (err instanceof UctarnaError && err.kind === 'unavailable') break;
    }
  }
  return summary;
}

/** Zapíše chybu synchronizace; u chyb Účtárny jen zprávu (bez stack trace). */
export function logSyncError(uctarnaId: string, err: unknown): void {
  if (err instanceof UctarnaError) {
    console.error(`[uctarna] Ověření požadavku ${uctarnaId} selhalo: ${err.message}`);
  } else {
    console.error(`[uctarna] Zpracování požadavku ${uctarnaId} selhalo:`, err);
  }
}
