/**
 * Textové volání LLM s rezervací kreditu (BIL-1).
 */

import { runBilledCall, settledCredits, type BillingOutcome } from '@ai-sedlacek/db/billing';
import { estimateInputTokens, reservationCredits } from '@ai-sedlacek/shared';
import { createMessage, type LlmResponse, type LlmStreamInterruptedError } from './llm';

export interface CallBilling {
  userId: string;
  jobId: string;
  /** Deterministický klíč operace – opakovaný běh jobu neúčtuje dvakrát. */
  referenceId: string;
  description: string;
  /** Svazek, ke kterému spotřeba patří (cena svazku, BIL-11). */
  collectionId?: string | null;
}

/** Kredity rezervované před textovým voláním: odhad vstupu + celý `maxTokens`. */
export function textCallReservation(params: Parameters<typeof createMessage>[0]): number {
  const promptText = [params.system ?? '', ...params.messages.map((m) => m.content)].join('\n');
  return reservationCredits([params.model], estimateInputTokens(promptText), params.maxTokens);
}

/**
 * Zarezervuje maximální cenu volání, zavolá model a vyúčtuje skutečnou spotřebu
 * (sazbou modelu z odpovědi); nevyužitá část rezervace se vrátí. Vyúčtování
 * proběhne hned po volání – i když volající výsledek nakonec neuloží (useknutý
 * výstup apod.), spotřeba vznikla.
 *
 * @throws InsufficientCreditError, když volný kredit na rezervaci nestačí –
 *   volání se pak vůbec nespustí
 */
export async function createBilledMessage(
  billing: CallBilling,
  params: Parameters<typeof createMessage>[0],
): Promise<{ response: LlmResponse; billing: BillingOutcome }> {
  const { result, billing: outcome } = await runBilledCall(
    { ...billing, amount: textCallReservation(params) },
    () => createMessage(params),
    (response) => [
      {
        referenceId: billing.referenceId,
        description: billing.description,
        model: response.model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        collectionId: billing.collectionId ?? null,
      },
    ],
    // Stream přerušený uprostřed generování už stál peníze – vyúčtuje se
    // spotřeba ze snapshotu, zbytek rezervace se vrátí (stejně jako u OCR).
    // Vlastní klíč: opakovaný běh téhož jobu volá znovu se stejným
    // `referenceId` a úplné volání se musí naúčtovat celé, ne se přeskočit
    // jako už zapsané.
    (err) =>
      isStreamInterrupted(err)
        ? [
            {
              referenceId: interruptedReferenceId(billing.referenceId),
              description: `${billing.description} (přerušeno)`,
              model: err.partial.model,
              inputTokens: err.partial.inputTokens,
              outputTokens: err.partial.outputTokens,
              collectionId: billing.collectionId ?? null,
            },
          ]
        : null,
  );
  if (!outcome.ok) logUnbilledCall(billing, result, outcome.error);
  return { response: result, billing: outcome };
}

/** Klíč částečného odečtu přerušeného volání (odlišný od úspěšného). */
export function interruptedReferenceId(referenceId: string): string {
  return `${referenceId}:interrupted`;
}

/** Podle jména – testy modul `./llm` mockují, třída v nich není k dispozici. */
function isStreamInterrupted(err: unknown): err is LlmStreamInterruptedError {
  return err instanceof Error && err.name === 'LlmStreamInterruptedError';
}

/**
 * Volání proběhlo (Anthropic ho účtuje), ale odečet kreditu selhal (chyba DB).
 * Strukturovaný záznam, podle kterého jde položku doúčtovat ručně – hledat
 * `UNBILLED_LLM_CALL` v logu workeru.
 */
function logUnbilledCall(billing: CallBilling, response: LlmResponse, error: unknown): void {
  console.error(
    '[Billing] UNBILLED_LLM_CALL',
    JSON.stringify({
      userId: billing.userId,
      jobId: billing.jobId,
      referenceId: billing.referenceId,
      description: billing.description,
      collectionId: billing.collectionId ?? null,
      model: response.model,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

/**
 * Totéž pro volání s více položkami vyúčtování (OCR dávka: hlavní pokus
 * a odmítnuté pokusy fallbacku) – jeden záznam na položku.
 */
export function logUnbilledCharges(
  context: { userId: string; jobId: string },
  charges: readonly {
    referenceId: string;
    description: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    collectionId?: string | null;
  }[],
  error: unknown,
): void {
  for (const charge of charges) {
    console.error(
      '[Billing] UNBILLED_LLM_CALL',
      JSON.stringify({
        userId: context.userId,
        jobId: context.jobId,
        referenceId: charge.referenceId,
        description: charge.description,
        collectionId: charge.collectionId ?? null,
        model: charge.model,
        inputTokens: charge.inputTokens,
        outputTokens: charge.outputTokens,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

/** Hláška do `errors` jobu, který se zastavil kvůli selhanému odečtu kreditu. */
export const BILLING_FAILED_MESSAGE =
  'Odečet kreditu selhal – výsledek posledního kroku je uložen, zpracování zastaveno';

/** Kredity skutečně odečtené za volání, nebo null, když vyúčtování selhalo (BIL-11). */
export function chargedCreditsOf(outcome: BillingOutcome): number | null {
  return outcome.ok ? settledCredits(outcome.settle) : null;
}
