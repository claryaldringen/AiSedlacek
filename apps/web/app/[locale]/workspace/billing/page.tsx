'use client';

import { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import { Link, usePathname, useRouter } from '@/i18n/navigation';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import QRCode from 'qrcode';
import { apiFetch } from '@/lib/infrastructure/api-client';
import { useDialogEscape } from '@/lib/use-dialog-escape';
import { cardReturnState, countNewlyPaid } from '@/lib/bank-payment-changes';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TokenTransaction {
  id: string;
  type: 'topup_stripe' | 'topup_bank' | 'consumption' | 'refund';
  amount: number;
  amountCzk: number | null;
  description: string;
  referenceId: string | null;
  createdAt: string;
}

interface BalanceResponse {
  balance: number;
  /** Kredit rezervovaný pro právě běžící placené akce (BIL-1). */
  reserved?: number;
  tokensPer100Czk: number;
  topUpEnabled: boolean;
  transactions: TokenTransaction[];
}

/** Dobití – platební požadavek založený v Účtárně (převod / QR, nebo karta). */
interface BankPayment {
  id: string;
  /** `manual` = zaplaceno, ale připsání čeká na ruční dořešení provozovatelem. */
  status: 'pending' | 'paid' | 'expired' | 'cancelled' | 'manual';
  /** Požadovaná částka v haléřích. */
  amountCzk: number;
  paidAmountCzk: number | null;
  variableSymbol: string;
  account: string;
  iban: string;
  /** Řetězec QR Platby – jen u čekající platby. */
  spayd: string | null;
  /** Odkaz na platbu kartou (server ho ověřil) – jen u čekající; `null` = bez karty. */
  cardUrl: string | null;
  expiresAt: string;
  createdAt: string;
  paidAt: string | null;
}

interface BankCheckResponse {
  credited: number;
  incomplete: boolean;
  balance: number;
  requests: BankPayment[];
  error?: string;
}

// ---------------------------------------------------------------------------
// Preset amounts
// ---------------------------------------------------------------------------

const PRESET_AMOUNTS = [200, 500, 1000, 2000];
/** Meze jednoho dobití v Kč – server je vynucuje stejně (karta i převod). */
const MIN_AMOUNT_CZK = 100;
const MAX_AMOUNT_CZK = 10_000;
/** Jak často se stránka sama ptá na stav čekající platby. */
const BANK_POLL_INTERVAL_MS = 20_000;
/** Po návratu z platby kartou se ptá častěji (server pustí jedno ověření za 5 s)… */
const CARD_RETURN_POLL_INTERVAL_MS = 6_000;
/** …ale jen chvíli; potvrzení od banky chodí během sekund. */
const CARD_RETURN_FAST_POLL_MS = 2 * 60_000;

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function BillingPage(): React.JSX.Element {
  return (
    <Suspense>
      <BillingContent />
    </Suspense>
  );
}

function BillingContent(): React.JSX.Element {
  const t = useTranslations('billing');
  const locale = useLocale();
  const searchParams = useSearchParams();

  // Data state
  const [balance, setBalance] = useState<number | null>(null);
  const [reserved, setReserved] = useState(0);
  const [tokensPer100Czk, setTokensPer100Czk] = useState<number>(0);
  /** `null` = zatím nenačteno (nebo načtení selhalo) – to není „dobíjení vypnuté“. */
  const [bankEnabled, setBankEnabled] = useState<boolean | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const [transactions, setTransactions] = useState<TokenTransaction[]>([]);
  const [loading, setLoading] = useState(true);

  // Platby přes Účtárnu (převod / QR i karta)
  const [bankAmount, setBankAmount] = useState('500');
  const [bankPayments, setBankPayments] = useState<BankPayment[]>([]);
  const [selectedPaymentId, setSelectedPaymentId] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [bankCreating, setBankCreating] = useState(false);
  const [bankCancelling, setBankCancelling] = useState(false);
  /** Platba, jejíž zrušení čeká na potvrzení v dialogu. */
  const [cancelTarget, setCancelTarget] = useState<BankPayment | null>(null);
  // Poslední známý seznam – podle něj se pozná platba, která se mezitím zaplatila.
  const bankPaymentsRef = useRef<BankPayment[]>([]);
  const [bankChecking, setBankChecking] = useState(false);
  /** Výsledek ověření u tlačítka; `unverified` = stav se nepodařilo zjistit. */
  const [bankResult, setBankResult] = useState<{ credited: number; unverified: boolean } | null>(
    null,
  );
  // Ověření právě běží – další tick průběžného dotazování se přeskočí.
  const bankCheckRunning = useRef(false);
  // Poslední odpověď ověření byla neúplná (Účtárna neodpověděla).
  const lastCheckIncomplete = useRef(false);
  /** Platba, ze které se uživatel právě vrátil z platební brány (`?payment=<id>`). */
  const [cardReturnId, setCardReturnId] = useState<string | null>(null);
  /** Do kdy se po návratu z brány ptát častěji. */
  const [fastPollUntil, setFastPollUntil] = useState<number | null>(null);

  // Success/cancel banner
  const [banner, setBanner] = useState<{ type: 'success' | 'cancelled'; message: string } | null>(
    null,
  );

  // ---------------------------------------------------------------------------
  // Load balance data
  // ---------------------------------------------------------------------------

  const loadBalance = useCallback(async (): Promise<void> => {
    try {
      const res = await apiFetch('/api/billing/balance');
      if (!res.ok) {
        setLoadFailed(true);
        return;
      }
      const data = (await res.json()) as BalanceResponse;
      setLoadFailed(false);
      setBalance(data.balance);
      setReserved(data.reserved ?? 0);
      setTokensPer100Czk(data.tokensPer100Czk);
      setBankEnabled(data.topUpEnabled);
      setTransactions(data.transactions);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBalance();
  }, [loadBalance]);

  // DOČASNÉ: návrat ze starého přímého Stripe Checkoutu (session založené před
  // přechodem na Účtárnu platí 24 h) – odstranit spolu se starým webhookem.
  useEffect(() => {
    if (searchParams.get('success') === 'true') {
      setBanner({
        type: 'success',
        message: t('paymentSuccess'),
      });
      // Refresh balance after a short delay (webhook needs time)
      const timer = setTimeout(() => void loadBalance(), 3000);
      return () => clearTimeout(timer);
    }
    if (searchParams.get('cancelled') === 'true') {
      setBanner({ type: 'cancelled', message: t('paymentCancelled') });
    }
  }, [searchParams, loadBalance, t]);

  // ---------------------------------------------------------------------------
  // Bank transfer: selected payment + QR code
  // ---------------------------------------------------------------------------

  const pendingPayments = bankPayments.filter((p) => p.status === 'pending');
  const closedPayments = bankPayments.filter((p) => p.status !== 'pending');
  const activePayment =
    pendingPayments.find((p) => p.id === selectedPaymentId) ?? pendingPayments[0] ?? null;
  const hasPendingPayment = pendingPayments.length > 0;

  // QR Platbu skládá Účtárna (`payment.spayd`), kreslí se v prohlížeči – obrázek
  // QR z Účtárny vyžaduje její API klíč a ten do prohlížeče nesmí.
  const activeSpayd = activePayment?.spayd ?? null;
  useEffect(() => {
    if (!activeSpayd) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(activeSpayd, { width: 200, margin: 2, errorCorrectionLevel: 'M' })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSpayd]);

  // ---------------------------------------------------------------------------
  // Handlers
  // ---------------------------------------------------------------------------

  /**
   * Načte přehled plateb (bez dotazu do Účtárny). Vrací, kolik plateb se od
   * posledního známého přehledu zaplatilo; `null`, když se načíst nepodařilo.
   */
  const loadBankPayments = useCallback(async (): Promise<number | null> => {
    try {
      const res = await apiFetch('/api/billing/payments');
      if (!res.ok) return null;
      const data = (await res.json()) as { requests: BankPayment[] };
      const newlyPaid = countNewlyPaid(bankPaymentsRef.current, data.requests);
      bankPaymentsRef.current = data.requests;
      setBankPayments(data.requests);
      return newlyPaid;
    } catch {
      return null;
    }
  }, []);

  /**
   * Ověří stav plateb převodem v Účtárně. Tiché ověření (při otevření stránky
   * a průběžně, dokud nějaká platba čeká) nehlásí chyby ani prázdný výsledek –
   * převod z jiné banky dorazí třeba až další pracovní den.
   */
  const runBankCheck = useCallback(
    async (silent: boolean): Promise<void> => {
      // Průběžný dotaz se s běžícím ověřením nepřekrývá (pomalá Účtárna).
      if (silent && bankCheckRunning.current) return;
      bankCheckRunning.current = true;
      if (!silent) {
        setBankChecking(true);
        setBankResult(null);
      }
      try {
        const res = await apiFetch('/api/billing/payments/check', { method: 'POST' });
        if (res.status === 429) {
          // Limit četnosti: jiné ověření proběhlo před chvílí, stav na serveru je
          // čerstvý. Ruční ověření proto ukáže výsledek z přehledu, ne ticho.
          if (!silent) {
            const newlyPaid = await loadBankPayments();
            await loadBalance();
            // Stav je „čerstvý“ jen tak, jak dopadlo poslední ověření: když
            // Účtárna tehdy neodpověděla, „žádné nové platby“ by nebyla pravda.
            setBankResult({
              credited: newlyPaid ?? 0,
              unverified: newlyPaid === null || (lastCheckIncomplete.current && newlyPaid === 0),
            });
          }
          return;
        }
        const data = (await res.json()) as BankCheckResponse;
        if (!res.ok) {
          if (!silent) setBanner({ type: 'cancelled', message: t('verificationError') });
          return;
        }

        // Kredit mohl připsat webhook dřív než tohle ověření – to pak samo nic
        // „nepřipsalo“. Úspěch se proto pozná i podle přechodu čekající → zaplaceno.
        const credited = Math.max(
          data.credited,
          countNewlyPaid(bankPaymentsRef.current, data.requests),
        );

        lastCheckIncomplete.current = data.incomplete;
        bankPaymentsRef.current = data.requests;
        setBankPayments(data.requests);
        setBalance(data.balance);
        if (!silent || credited > 0) {
          // Účtárna neodpověděla a nic se nepřipsalo: „žádné nové platby“ by
          // nebyla pravda – stav se jen nepodařilo ověřit.
          setBankResult({ credited, unverified: data.incomplete && credited === 0 });
        }
        // Historie transakcí se mění jen s novou platbou.
        if (credited > 0) void loadBalance();
      } catch {
        if (!silent) setBanner({ type: 'cancelled', message: t('serverError') });
      } finally {
        bankCheckRunning.current = false;
        if (!silent) setBankChecking(false);
      }
    },
    [loadBalance, loadBankPayments, t],
  );

  // Při otevření stránky načíst platby a jednou je ověřit (webhook nemusel dorazit).
  const bankInitDone = useRef(false);
  useEffect(() => {
    if (!bankEnabled || bankInitDone.current) return;
    bankInitDone.current = true;
    // Návrat z platby kartou: tu platbu vybrat a hned ověřit. Adresa sama nic
    // neznamená (vede na ni i odkaz „zpět“ bez zaplacení) – o zaplacení
    // rozhoduje jen stav ze serveru, do té doby „zpracovává se“.
    const returned = searchParams.get('payment');
    if (returned) {
      setSelectedPaymentId(returned);
      setCardReturnId(returned);
      setFastPollUntil(Date.now() + CARD_RETURN_FAST_POLL_MS);
      // Parametr z adresy pryč: reload ani záložka už ověřování nezačnou znovu.
      router.replace(pathname, { scroll: false });
    }
    void loadBankPayments().then(() => runBankCheck(true));
  }, [bankEnabled, loadBankPayments, runBankCheck, searchParams, router, pathname]);

  // Dokud nějaká platba čeká, ptát se průběžně – jen ve viditelné záložce.
  // Po návratu z platby kartou chvíli častěji.
  useEffect(() => {
    // Rychlé dotazování má konec, i když zrovna žádná platba nečeká.
    if (fastPollUntil !== null && (!bankEnabled || !hasPendingPayment)) {
      const left = Math.max(0, fastPollUntil - Date.now());
      const stop = setTimeout(() => setFastPollUntil(null), left);
      return () => clearTimeout(stop);
    }
    if (!bankEnabled || !hasPendingPayment) return;
    const timer = setInterval(
      () => {
        if (fastPollUntil !== null && Date.now() > fastPollUntil) setFastPollUntil(null);
        if (document.visibilityState === 'visible') void runBankCheck(true);
      },
      fastPollUntil !== null ? CARD_RETURN_POLL_INTERVAL_MS : BANK_POLL_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [bankEnabled, hasPendingPayment, runBankCheck, fastPollUntil]);

  /** Platba, ze které se uživatel vrátil z brány – jen pokud je jeho a známe ji. */
  const cardReturnPayment = cardReturnId
    ? (bankPayments.find((p) => p.id === cardReturnId) ?? null)
    : null;
  const cardReturn = cardReturnState(bankPayments, cardReturnId, fastPollUntil !== null);

  const bankAmountCzk = /^\d+$/.test(bankAmount.trim()) ? parseInt(bankAmount, 10) : 0;
  const bankAmountValid = bankAmountCzk >= MIN_AMOUNT_CZK && bankAmountCzk <= MAX_AMOUNT_CZK;

  const handleCreateBankPayment = async (): Promise<void> => {
    if (!bankAmountValid) return;
    setBankCreating(true);
    setBankResult(null);
    try {
      const res = await apiFetch('/api/billing/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountCzk: bankAmountCzk }),
      });
      const data = (await res.json()) as { request?: BankPayment; error?: string };
      if (!res.ok || !data.request) {
        setBanner({ type: 'cancelled', message: data.error ?? t('checkoutError') });
        // Strop nezaplacených plateb: přehled v této záložce může být zastaralý.
        if (res.status === 409) void loadBankPayments();
        return;
      }
      const created = data.request;
      bankPaymentsRef.current = [
        created,
        ...bankPaymentsRef.current.filter((p) => p.id !== created.id),
      ];
      setBankPayments(bankPaymentsRef.current);
      setSelectedPaymentId(created.id);
    } catch {
      setBanner({ type: 'cancelled', message: t('serverError') });
      // Ztratila se jen odpověď? Platba mohla vzniknout – načíst přehled.
      void loadBankPayments();
    } finally {
      setBankCreating(false);
    }
  };

  const handleCancelBankPayment = async (id: string): Promise<void> => {
    setBankCancelling(true);
    setBankResult(null);
    try {
      const res = await apiFetch(`/api/billing/payments/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
      });
      const data = (await res.json()) as { request?: BankPayment; error?: string };
      if (!res.ok || !data.request) {
        setBanner({ type: 'cancelled', message: data.error ?? t('serverError') });
        return;
      }
      const updated = data.request;
      bankPaymentsRef.current = bankPaymentsRef.current.map((p) =>
        p.id === updated.id ? updated : p,
      );
      setBankPayments(bankPaymentsRef.current);
      if (updated.status === 'paid') {
        // Platba dorazila dřív než zrušení – kredit je připsaný.
        setBanner({ type: 'success', message: t('transferPaidMeanwhile') });
        void loadBalance();
      }
    } catch {
      setBanner({ type: 'cancelled', message: t('serverError') });
    } finally {
      setBankCancelling(false);
      setCancelTarget(null);
    }
  };

  // Potvrzení zrušení: Escape dialog zavře (ne během odesílání).
  useDialogEscape(cancelTarget !== null && !bankCancelling, () => setCancelTarget(null));

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  const formatTokens = (n: number): string => n.toLocaleString(locale);

  const formatTokensCompact = (n: number): string => {
    const abs = Math.abs(n);
    if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace('.0', '')}M`;
    if (abs >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
    return n.toString();
  };

  const formatDate = (iso: string): string =>
    new Date(iso).toLocaleString(locale, {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

  const formatDay = (iso: string): string =>
    new Date(iso).toLocaleDateString(locale, { day: 'numeric', month: 'numeric', year: 'numeric' });

  /** Částka v haléřích jako Kč – celé koruny bez desetinných míst. */
  const formatCzk = (halere: number): string =>
    (halere / 100).toLocaleString(locale, {
      minimumFractionDigits: halere % 100 === 0 ? 0 : 2,
      maximumFractionDigits: 2,
    });

  const bankStatusLabel = (status: BankPayment['status']): string => {
    switch (status) {
      case 'pending':
        return t('transferPending');
      case 'paid':
        return t('transferPaid');
      case 'expired':
        return t('transferExpired');
      case 'cancelled':
        return t('transferCancelled');
      case 'manual':
        return t('transferManual');
    }
  };

  const typeLabel = (type: TokenTransaction['type']): string => {
    switch (type) {
      case 'topup_stripe':
        return t('typeCard');
      case 'topup_bank':
        return t('typeTransfer');
      case 'consumption':
        return t('typeConsumption');
      case 'refund':
        return t('typeRefund');
    }
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Header bar */}
      <div className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-3">
          <Link
            href="/workspace"
            className="flex items-center gap-1 rounded-md px-2 py-1 text-sm text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
          >
            <svg
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M10.5 19.5 3 12m0 0 7.5-7.5M3 12h18"
              />
            </svg>
            {t('back')}
          </Link>
          <h1 className="text-lg font-semibold text-slate-800">{t('title')}</h1>
        </div>
      </div>

      <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
        {/* Banner */}
        {banner && (
          <div
            className={[
              'flex items-center gap-2 rounded-lg border px-4 py-3 text-sm',
              banner.type === 'success'
                ? 'border-green-200 bg-green-50 text-green-700'
                : 'border-amber-200 bg-amber-50 text-amber-700',
            ].join(' ')}
          >
            {banner.type === 'success' ? (
              <svg
                className="h-4 w-4 shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"
                />
              </svg>
            ) : (
              <svg
                className="h-4 w-4 shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 9v3.75m9-.75a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 3.75h.008v.008H12v-.008Z"
                />
              </svg>
            )}
            <span>{banner.message}</span>
            <button
              onClick={() => setBanner(null)}
              className="ml-auto text-current opacity-50 hover:opacity-100"
            >
              &times;
            </button>
          </div>
        )}

        {/* Balance card */}
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
          <div className="px-5 py-5">
            <p className="mb-1 text-sm font-medium text-slate-500">{t('currentBalance')}</p>
            {loading ? (
              <div className="h-9 w-48 animate-pulse rounded bg-slate-100" />
            ) : (
              <>
                <p className="text-3xl font-bold tabular-nums text-slate-800">
                  {formatTokens(balance ?? 0)}{' '}
                  <span className="text-lg font-normal text-slate-400">{t('tokens')}</span>
                </p>
                {reserved > 0 && (
                  <p className="mt-1 text-xs text-amber-700">
                    {t('reservedForRunning', { tokens: formatTokens(reserved) })}
                  </p>
                )}
                {tokensPer100Czk > 0 && (
                  <p className="mt-1 text-xs text-slate-400">
                    {t('tokensPerPrice', { tokens: formatTokensCompact(tokensPer100Czk) })}
                  </p>
                )}
              </>
            )}
          </div>
        </div>

        {/* Bez Účtárny nejde dobíjet ničím – říct to, ne ukázat prázdnou stránku. */}
        {/* Nenačtený stav není „dobíjení vypnuté“ – ukázat chybu a nabídnout opakování. */}
        {!loading && loadFailed && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-700">
            <p>{t('loadError')}</p>
            <button
              onClick={() => {
                setLoading(true);
                void loadBalance();
              }}
              className="rounded-lg border border-red-300 bg-white px-3 py-1.5 text-sm font-medium text-red-700 transition-colors hover:bg-red-50"
            >
              {t('retryLoad')}
            </button>
          </div>
        )}

        {!loading && bankEnabled === false && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-5 py-4 text-sm text-amber-800">
            <p className="font-medium">{t('topUpUnavailableTitle')}</p>
            <p className="mt-1">{t('topUpUnavailable')}</p>
          </div>
        )}

        {/* Dobití přes Účtárnu: jedna platba, zaplatit jde převodem / QR nebo kartou */}
        {bankEnabled && (
          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
            <div className="border-b border-slate-100 px-5 py-3">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-700">
                <svg
                  className="h-4 w-4 text-slate-400"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M12 21v-8.25M15.75 21v-8.25M8.25 21v-8.25M3 9l9-6 9 6m-1.5 12V10.332A48.36 48.36 0 0 0 12 9.75c-2.551 0-5.056.2-7.5.582V21M3 21h18M12 6.75h.008v.008H12V6.75Z"
                  />
                </svg>
                {t('topUpSection')}
              </h2>
            </div>
            <div className="space-y-5 px-5 py-4">
              {/* New payment */}
              <div>
                <div className="mb-3 flex flex-wrap gap-2">
                  {PRESET_AMOUNTS.map((amount) => (
                    <button
                      key={amount}
                      onClick={() => setBankAmount(String(amount))}
                      className={[
                        'rounded-lg border px-4 py-2 text-sm font-medium transition-colors',
                        bankAmountCzk === amount
                          ? 'border-blue-500 bg-blue-50 text-blue-700'
                          : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50',
                      ].join(' ')}
                    >
                      {amount} {t('currency')}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="bank-amount" className="text-sm text-slate-500">
                    {t('amount')}
                  </label>
                  <input
                    id="bank-amount"
                    type="number"
                    inputMode="numeric"
                    min={MIN_AMOUNT_CZK}
                    max={MAX_AMOUNT_CZK}
                    step={1}
                    value={bankAmount}
                    onChange={(e) => setBankAmount(e.target.value)}
                    className="w-28 rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-700 outline-none transition-colors focus:border-blue-400 focus:ring-1 focus:ring-blue-400"
                  />
                  <span className="text-sm text-slate-400">{t('currency')}</span>
                  <button
                    onClick={() => void handleCreateBankPayment()}
                    disabled={bankCreating || !bankAmountValid}
                    className="rounded-lg bg-slate-800 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {bankCreating
                      ? t('creatingTransfer')
                      : bankAmountValid
                        ? t('createTransfer', {
                            amount: bankAmountCzk,
                            tokens: formatTokensCompact(
                              Math.floor((bankAmountCzk / 100) * tokensPer100Czk),
                            ),
                          })
                        : t('createTransferShort')}
                  </button>
                </div>
                {!bankAmountValid && (
                  <p className="mt-2 text-xs text-slate-400">
                    {t('transferAmountRange', {
                      min: MIN_AMOUNT_CZK.toLocaleString(locale),
                      max: MAX_AMOUNT_CZK.toLocaleString(locale),
                    })}
                  </p>
                )}
              </div>

              {/* Návrat z platby kartou */}
              {cardReturnPayment && cardReturn === 'paid' && (
                <p className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700">
                  {t('cardPaid', {
                    amount: formatCzk(
                      cardReturnPayment.paidAmountCzk ?? cardReturnPayment.amountCzk,
                    ),
                  })}
                </p>
              )}
              {cardReturn === 'processing' && (
                <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                  <span className="mt-1 h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500" />
                  <span>{t('cardProcessing')}</span>
                </p>
              )}
              {cardReturn === 'unconfirmed' && (
                <p className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
                  {t('cardUnconfirmed')}
                </p>
              )}

              {/* Pending payments */}
              {activePayment && (
                <div className="border-t border-slate-100 pt-4">
                  {pendingPayments.length > 1 && (
                    <div className="mb-4 flex flex-wrap gap-2">
                      {pendingPayments.map((payment) => (
                        <button
                          key={payment.id}
                          onClick={() => setSelectedPaymentId(payment.id)}
                          className={[
                            'rounded-full border px-3 py-1 text-xs font-medium transition-colors',
                            payment.id === activePayment.id
                              ? 'border-blue-500 bg-blue-50 text-blue-700'
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50',
                          ].join(' ')}
                        >
                          {formatCzk(payment.amountCzk)} {t('currency')} · {payment.variableSymbol}
                        </button>
                      ))}
                    </div>
                  )}

                  {activePayment.cardUrl && (
                    <div className="mb-5">
                      <a
                        href={activePayment.cardUrl}
                        className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700"
                      >
                        <svg
                          className="h-4 w-4"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M2.25 8.25h19.5M2.25 9h19.5m-16.5 5.25h6m-6 2.25h3m-3.75 3h15a2.25 2.25 0 0 0 2.25-2.25V6.75A2.25 2.25 0 0 0 19.5 4.5h-15a2.25 2.25 0 0 0-2.25 2.25v10.5A2.25 2.25 0 0 0 4.5 19.5Z"
                          />
                        </svg>
                        {t('payByCard', { amount: formatCzk(activePayment.amountCzk) })}
                      </a>
                      <p className="mt-3 text-xs font-medium uppercase tracking-wider text-slate-400">
                        {t('orByTransfer')}
                      </p>
                    </div>
                  )}

                  <div className="flex flex-col gap-6 sm:flex-row">
                    {/* QR code */}
                    <div className="flex flex-col items-center gap-2">
                      {qrDataUrl ? (
                        <img
                          src={qrDataUrl}
                          alt={t('qrPayment')}
                          className="h-[200px] w-[200px] rounded-lg border border-slate-100"
                        />
                      ) : (
                        <div className="h-[200px] w-[200px] animate-pulse rounded-lg border border-dashed border-slate-200 bg-slate-50" />
                      )}
                      <span className="flex items-center gap-2 text-xs text-amber-700">
                        <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" />
                        {t('transferPending')}
                      </span>
                    </div>

                    {/* Payment details */}
                    <div className="flex-1 space-y-3">
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
                            {t('accountNumber')}
                          </p>
                          <p className="mt-0.5 font-mono text-sm text-slate-700">
                            {activePayment.account}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
                            {t('transferAmount')}
                          </p>
                          <p className="mt-0.5 font-mono text-sm font-semibold text-slate-800">
                            {formatCzk(activePayment.amountCzk)} {t('currency')}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
                            {t('variableSymbol')}
                          </p>
                          <p className="mt-0.5 font-mono text-lg font-semibold text-slate-800">
                            {activePayment.variableSymbol}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
                            {t('validUntilLabel')}
                          </p>
                          <p className="mt-0.5 text-sm text-slate-700">
                            {formatDay(activePayment.expiresAt)}
                          </p>
                        </div>
                      </div>
                      <p className="text-xs text-slate-400">{t('bankInstructions')}</p>

                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          onClick={() => void runBankCheck(false)}
                          disabled={bankChecking}
                          className="flex items-center gap-2 rounded-lg bg-slate-800 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {bankChecking ? t('verifying') : t('verifyPayment')}
                        </button>
                        <button
                          onClick={() => setCancelTarget(activePayment)}
                          disabled={bankCancelling}
                          className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {t('cancelTransfer')}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Check result */}
              {bankResult && (
                <p className="text-sm">
                  {bankResult.credited > 0 ? (
                    <span className="text-green-600">
                      {t('paymentsCredited', {
                        credited: bankResult.credited,
                        balance: formatTokens(balance ?? 0),
                      })}
                    </span>
                  ) : bankResult.unverified ? (
                    <span className="text-amber-700">{t('bankUnavailable')}</span>
                  ) : (
                    <span className="text-slate-500">
                      {t('noNewPayments', { balance: formatTokens(balance ?? 0) })}
                    </span>
                  )}
                </p>
              )}

              {/* Recently closed payments */}
              {closedPayments.length > 0 && (
                <div className="border-t border-slate-100 pt-3">
                  <p className="mb-2 text-xs font-medium uppercase tracking-wider text-slate-400">
                    {t('recentTransfers')}
                  </p>
                  <ul className="space-y-1">
                    {closedPayments.map((payment) => (
                      <li
                        key={payment.id}
                        className="flex flex-wrap items-center gap-x-3 text-sm text-slate-500"
                      >
                        <span className="tabular-nums">{formatDay(payment.createdAt)}</span>
                        <span className="font-medium tabular-nums text-slate-700">
                          {formatCzk(payment.paidAmountCzk ?? payment.amountCzk)} {t('currency')}
                        </span>
                        <span className="font-mono text-xs">{payment.variableSymbol}</span>
                        <span
                          className={[
                            'rounded-full px-2 py-0.5 text-xs font-medium',
                            payment.status === 'paid'
                              ? 'bg-green-50 text-green-700'
                              : payment.status === 'manual'
                                ? 'bg-amber-50 text-amber-700'
                                : 'bg-slate-100 text-slate-500',
                          ].join(' ')}
                        >
                          {bankStatusLabel(payment.status)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {closedPayments.some((payment) => payment.status === 'manual') && (
                    <p className="mt-2 text-xs text-amber-700">{t('transferManualHint')}</p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Transaction history */}
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
          <div className="border-b border-slate-100 px-5 py-3">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-700">
              <svg
                className="h-4 w-4 text-slate-400"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 6v6h4.5m4.5 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"
                />
              </svg>
              {t('transactionHistory')}
            </h2>
          </div>
          <div className="overflow-x-auto">
            {loading ? (
              <div className="flex items-center justify-center py-12">
                <svg
                  className="h-5 w-5 animate-spin text-slate-400"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
              </div>
            ) : transactions.length === 0 ? (
              <div className="px-5 py-8 text-center text-sm text-slate-400">
                {t('noTransactions')}
              </div>
            ) : (
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-100 text-left text-xs font-medium uppercase tracking-wider text-slate-400">
                    <th className="px-5 py-2">{t('columnDate')}</th>
                    <th className="px-5 py-2">{t('columnType')}</th>
                    <th className="px-5 py-2 text-right">{t('columnTokens')}</th>
                    <th className="px-5 py-2">{t('columnDescription')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {transactions.map((tx) => (
                    <tr key={tx.id} className="hover:bg-slate-50">
                      <td className="whitespace-nowrap px-5 py-2 text-sm text-slate-500">
                        {formatDate(tx.createdAt)}
                      </td>
                      <td className="px-5 py-2">
                        <span
                          className={[
                            'inline-block rounded-full px-2 py-0.5 text-xs font-medium',
                            tx.amount > 0 ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600',
                          ].join(' ')}
                        >
                          {typeLabel(tx.type)}
                        </span>
                      </td>
                      <td
                        className={[
                          'whitespace-nowrap px-5 py-2 text-right text-sm font-medium tabular-nums',
                          tx.amount > 0 ? 'text-green-600' : 'text-red-500',
                        ].join(' ')}
                      >
                        {tx.amount > 0 ? '+' : ''}
                        {formatTokens(tx.amount)}
                      </td>
                      <td className="px-5 py-2 text-sm text-slate-500">{tx.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* Potvrzení zrušení platby převodem */}
      {cancelTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
          <div
            className="absolute inset-0 bg-black/40"
            onClick={() => {
              if (!bankCancelling) setCancelTarget(null);
            }}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="cancel-transfer-dialog-title"
            aria-describedby="cancel-transfer-dialog-text"
            className="relative w-full max-w-md rounded-lg bg-white p-6 shadow-xl"
          >
            <h2
              id="cancel-transfer-dialog-title"
              className="mb-2 text-lg font-semibold text-slate-800"
            >
              {t('cancelTransferTitle', {
                amount: formatCzk(cancelTarget.amountCzk),
                variableSymbol: cancelTarget.variableSymbol,
              })}
            </h2>
            <p id="cancel-transfer-dialog-text" className="mb-5 text-sm text-slate-600">
              {t('cancelTransferWarning')}
            </p>
            <div className="flex justify-end gap-2">
              <button
                autoFocus
                onClick={() => setCancelTarget(null)}
                disabled={bankCancelling}
                className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('keepTransfer')}
              </button>
              <button
                onClick={() => void handleCancelBankPayment(cancelTarget.id)}
                disabled={bankCancelling}
                className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {bankCancelling ? t('cancellingTransfer') : t('cancelTransfer')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
