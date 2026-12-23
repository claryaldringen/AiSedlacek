/**
 * Worker handler for translating collection context to another language.
 */

import { createBilledMessage } from '../lib/billed-message';
import { JobError } from '../lib/job-error';
import { LANGUAGE_NAMES, requireTranslationLanguage } from '../lib/languages';
import { prisma } from '@ai-sedlacek/db';
import { LLM_MAX_TOKENS, TEXT_MODEL, buildTranslateContextPrompt } from '@ai-sedlacek/shared';
import { saveCollectionContext } from '../lib/collection-context';
import { finishRunningJob } from '../lib/job-status';

export interface TranslateContextJobData {
  collectionId: string;
  targetLanguage: string;
  userId: string;
}

export async function handleTranslateContext(
  jobId: string,
  data: TranslateContextJobData,
): Promise<void> {
  const { collectionId, userId } = data;
  // Jazyky jdou do promptu – ověřit dřív, než se cokoli rezervuje
  const targetLanguage = requireTranslationLanguage(
    data.targetLanguage,
    'Cílový jazyk překladu kontextu',
  );

  const collection = await prisma.collection.findUnique({
    where: { id: collectionId },
    select: { userId: true, context: true, contextLanguage: true, name: true },
  });

  // Svazek musí patřit uživateli, na jehož účet job běží (stejně jako ostatní handlery)
  if (!collection || collection.userId !== userId || !collection.context) {
    throw new Error(`Collection ${collectionId} not found or has no context`);
  }
  // Kontext na začátku jobu – překlad ho nahrazuje, jen pokud se mezitím nezměnil
  const baseContext = collection.context;
  // Neurčený jazyk kontextu = čeština; kód mimo seznam (starší data) do promptu nesmí
  const contextLanguage =
    collection.contextLanguage == null
      ? null
      : requireTranslationLanguage(collection.contextLanguage, 'Uložený jazyk kontextu svazku');
  // Kontext už v cílovém jazyce je (routa to odmítá; pojistka pro starší a souběžné
  // joby – kontext mezitím přepsal import nebo jiný překlad): placené volání bez
  // užitku se nespustí, nic se nerezervuje.
  if ((contextLanguage ?? 'cs') === targetLanguage) {
    throw new JobError('unknown', 'Kontext svazku už je v cílovém jazyce – překlad se nespustil');
  }

  await prisma.processingJob.update({
    where: { id: jobId },
    data: { currentStep: 'Translating context…' },
  });

  // Název cílového jazyka pro popis odečtu (prompt si názvy jazyků doplní sám)
  const targetLang = LANGUAGE_NAMES[targetLanguage];

  // Rezervace před voláním, vyúčtování hned po něm (BIL-1) – i když se výsledek
  // neuloží, tokeny se spotřebovaly. Bez volného kreditu se model nezavolá.
  const { response } = await createBilledMessage(
    {
      userId,
      jobId,
      // Deterministický klíč z jobu (BIL-3, dřív Date.now())
      referenceId: `translate-context:${jobId}:${collectionId}:${targetLanguage}`,
      description: `Překlad kontextu svazku ${collection.name} do ${targetLang}`,
      collectionId,
    },
    {
      model: TEXT_MODEL,
      // Dlouhý kontext se do 4096 tokenů nevešel a useknutý překlad nahradil originál.
      maxTokens: LLM_MAX_TOKENS.translateContext,
      messages: [
        {
          role: 'user',
          content: buildTranslateContextPrompt({
            contextLanguage,
            targetLanguage,
            context: collection.context,
          }),
        },
      ],
    },
  );

  // Překlad nahrazuje originál (ten zůstane v historii verzí) – přepsat ho smí
  // jen kompletní, neprázdný výstup (DAT-2).
  const context = response.text.trim();
  if (response.stopReason !== 'end_turn' || context === '') {
    throw new Error('Model nevrátil kompletní překlad kontextu – kontext svazku zůstal beze změny');
  }

  await saveCollectionContext({
    jobId,
    collectionId,
    baseContext,
    context,
    contextLanguage: targetLanguage,
    source: 'ai_translate',
    model: response.model,
  });

  // Mark job as completed (zrušený job se nepřepisuje)
  await finishRunningJob(jobId, {
    status: 'completed',
    currentStep: 'Hotovo',
    completedPages: 1,
  });
}
