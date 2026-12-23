/**
 * Worker handler for generating collection context from transcriptions.
 */

import { createBilledMessage } from '../lib/billed-message';
import { prisma } from '@ai-sedlacek/db';
import { LLM_MAX_TOKENS, TEXT_MODEL } from '@ai-sedlacek/shared';
import { saveCollectionContext, type CollectionMetadata } from '../lib/collection-context';
import { finishRunningJob } from '../lib/job-status';

export interface GenerateContextJobData {
  collectionId: string;
  pageIds: string[];
  userId: string;
}

export async function handleGenerateContext(
  jobId: string,
  data: GenerateContextJobData,
): Promise<void> {
  const { collectionId, pageIds, userId } = data;

  await prisma.processingJob.update({
    where: { id: jobId },
    data: { currentStep: 'Načítám svazek a stránky…' },
  });

  // Verify collection belongs to user
  const collection = await prisma.collection.findUnique({
    where: { id: collectionId },
    select: { userId: true, name: true, context: true },
  });
  if (!collection || collection.userId !== userId) {
    throw new Error('Svazek nenalezen');
  }
  // Kontext na začátku jobu – při ukládání se z něj ověřuje, že ho uživatel
  // mezitím ručně neupravil (saveCollectionContext).
  const baseContext = collection.context;

  // Load pages with documents — only done pages with transcription
  const pagesWithDocs = await prisma.page.findMany({
    where: {
      id: { in: pageIds },
      collectionId,
      status: 'done',
      document: { isNot: null },
    },
    include: {
      document: {
        select: { transcription: true },
      },
    },
    orderBy: { order: 'asc' },
  });

  if (pagesWithDocs.length === 0) {
    throw new Error('Žádné zpracované stránky s transkripcí');
  }

  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      currentStep: `Generuji kontext z ${pagesWithDocs.length} stránek…`,
      totalPages: 2, // 2 steps: context generation + metadata extraction
      completedPages: 0,
    },
  });

  // Concatenate transcriptions with page labels
  let concatenated = pagesWithDocs
    .map((page, idx) => {
      const label = page.displayName || page.filename;
      return `--- Stránka ${idx + 1}: ${label} ---\n${page.document?.transcription ?? ''}`;
    })
    .join('\n\n');

  // Truncate to ~100k characters if too long
  if (concatenated.length > 100_000) {
    concatenated = concatenated.slice(0, 100_000) + '\n\n[... text zkrácen ...]';
  }

  const prompt = `Jsi expert na historické rukopisy. Z následujících přepisů stránek starého textu vytvoř podrobný kontext díla v českém jazyce.

Extrahuj a strukturuj tyto informace (pokud jsou dostupné):
- Název díla
- Autor / původ
- Datace (přibližný rok nebo období vzniku)
- Jazyk textu
- Knihovna / úložiště a signatura
- Fyzický popis (počet listů, rozměry, materiál)
- Obsah a struktura díla
- Historický kontext
- Provenience (dějiny vlastnictví)

Výstup formátuj jako přehledný markdown s nadpisy a tabulkami.

Přepisy stránek:
${concatenated}`;

  // Call Claude Sonnet – s rezervací maximální ceny a vyúčtováním hned po volání
  // (BIL-1), ne až po zápisu do DB. Bez volného kreditu se model nezavolá.
  const { response, billing: contextBilling } = await createBilledMessage(
    {
      userId,
      jobId,
      // Deterministický klíč z jobu (BIL-3, dřív Date.now())
      referenceId: `generate-context:${jobId}:${collectionId}`,
      description: `Generování kontextu svazku ${collection.name} z ${pagesWithDocs.length} stránek`,
      collectionId,
    },
    {
      model: TEXT_MODEL,
      // Kontext se ukládá jen kompletní (stopReason === 'end_turn') – limit musí
      // stačit i pro velké svazky, stejně jako fetch-context a translate-context.
      maxTokens: LLM_MAX_TOKENS.generateContext,
      messages: [{ role: 'user', content: prompt }],
    },
  );

  const context = response.text;

  // Přepsat kontext smí jen kompletní, neprázdný výstup (DAT-2, stejně jako
  // fetch-context ve webu) – useknutý text by se jinak stal aktuálním kontextem.
  if (response.stopReason !== 'end_turn' || context.trim() === '') {
    throw new Error('Model nevrátil kompletní kontext – kontext svazku zůstal beze změny');
  }

  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      completedPages: 1,
      currentStep: 'Extrahuji metadata…',
    },
  });

  // Try to extract structured metadata with a second call
  let metadata: CollectionMetadata | null = null;

  try {
    // Odečet za kontext selhal (chyba DB, položka je v logu UNBILLED_LLM_CALL) –
    // další placené volání se už nespouští; hotový kontext se uloží.
    if (!contextBilling.ok) {
      throw new Error('Odečet kreditu selhal – extrakce metadat přeskočena');
    }
    // Vyúčtuje se hned po volání, před parsováním – neplatný JSON jinak přeskočil
    // odečet a volání bylo zadarmo. Bez volného kreditu se metadata přeskočí
    // (best-effort), kontext se uloží.
    const { response: metadataResponse } = await createBilledMessage(
      {
        userId,
        jobId,
        // Deterministický klíč z jobu (BIL-3, dřív Date.now())
        referenceId: `generate-context-meta:${jobId}:${collectionId}`,
        description: `Metadata kontextu svazku ${collection.name}`,
        collectionId,
      },
      {
        model: TEXT_MODEL,
        maxTokens: LLM_MAX_TOKENS.contextMetadata,
        messages: [
          {
            role: 'user',
            content: `Z následujícího kontextu historického díla extrahuj strukturovaná metadata. Vrať POUZE platný JSON objekt bez markdown backticks, bez dalšího textu.

Formát:
{
  "title": "název díla nebo null",
  "author": "autor nebo null",
  "yearFrom": číslo nebo null,
  "yearTo": číslo nebo null,
  "librarySignature": "signatura nebo null",
  "abstract": "stručný popis do 200 znaků nebo null"
}

Kontext:
${context}`,
          },
        ],
      },
    );

    // Model občas obalí JSON do ``` bloku i přes instrukci.
    const metadataText = metadataResponse.text
      .replace(/^\s*```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/, '')
      .trim();

    if (metadataText) {
      const parsed = JSON.parse(metadataText) as Record<string, unknown>;
      metadata = {
        title: typeof parsed.title === 'string' ? parsed.title : undefined,
        author: typeof parsed.author === 'string' ? parsed.author : undefined,
        yearFrom: typeof parsed.yearFrom === 'number' ? parsed.yearFrom : undefined,
        yearTo: typeof parsed.yearTo === 'number' ? parsed.yearTo : undefined,
        librarySignature:
          typeof parsed.librarySignature === 'string' ? parsed.librarySignature : undefined,
        abstract: typeof parsed.abstract === 'string' ? parsed.abstract : undefined,
      };
    }
  } catch (err) {
    // Metadata extraction is best-effort — kontext se uloží i bez nich
    console.warn(
      `[Worker:generate-context] Metadata skipped for job ${jobId}:`,
      err instanceof Error ? err.message : err,
    );
  }

  await prisma.processingJob.update({
    where: { id: jobId },
    data: { currentStep: 'Ukládám kontext…' },
  });

  // Save context and metadata to collection – podmíněně (ruční úprava kontextu
  // během jobu má přednost) a metadata jen do prázdných polí.
  // Worker prompt is in Czech, so generated context is always in Czech
  await saveCollectionContext({
    jobId,
    collectionId,
    baseContext,
    context,
    contextLanguage: 'cs',
    source: 'ai_generate',
    model: response.model,
    metadata,
  });

  // Mark job as completed (zrušený job se nepřepisuje)
  await finishRunningJob(jobId, {
    status: 'completed',
    currentStep: 'Hotovo',
    completedPages: 2,
  });
}
