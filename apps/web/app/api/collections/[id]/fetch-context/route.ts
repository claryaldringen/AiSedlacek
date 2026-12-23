import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { InsufficientCreditError, checkBalance, runBilledCall } from '@/lib/infrastructure/billing';
import { insufficientCreditResponse } from '@/lib/infrastructure/credit';
import { publicLlmError } from '@/lib/infrastructure/llm-errors';
import { safeFetch, readBodyWithLimit, UnsafeUrlError } from '@/lib/infrastructure/safe-fetch';
import { contextLanguageFromRequest, getApiTranslations } from '@/lib/infrastructure/api-locale';
import { createClaudeClient, createTextMessage, type LlmResponse } from '@ai-sedlacek/ocr/claude';
import {
  withCollectionVersionRetry,
  writeCollectionContext,
} from '@/lib/infrastructure/collection-versioning';
import {
  LLM_MAX_TOKENS,
  TEXT_MODEL,
  TEXT_EFFORT,
  buildContextFromTextPrompt,
  buildContextFromUrlPrompt,
  buildContextMetadataPrompt,
  buildMergeContextPrompt,
  estimateInputTokens,
  fetchContextSourceLabel,
  reservationCredits,
  type TranslationLanguage,
} from '@ai-sedlacek/shared';

const MAX_FETCH_BYTES = 5 * 1024 * 1024; // 5 MB of HTML is plenty for context

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Fetch a URL and extract relevant manuscript context using Claude.
 * Saves the extracted context to the collection.
 */
export async function POST(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: t('invalidJson') }, { status: 400 });
  }

  const { url, text } = (body as { url?: string; text?: string }) ?? {};
  // Ořezaná URL – tatáž hodnota se stahuje, vkládá do promptu, do popisu odečtu
  // i do seznamu zdrojů svazku
  const sourceUrl = typeof url === 'string' ? url.trim() : '';
  const hasUrl = sourceUrl !== '';
  const hasText = typeof text === 'string' && text.trim() !== '';
  if (!hasUrl && !hasText) {
    return NextResponse.json({ error: t('missingUrl') }, { status: 400 });
  }

  const collection = await prisma.collection.findUnique({ where: { id } });
  if (!collection || collection.userId !== userId) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  // Předběžná kontrola ještě před stahováním URL (BIL-1); závazná rezervace
  // s odhadem vstupu proběhne těsně před voláním modelu.
  const minimum = reservationCredits([TEXT_MODEL], 0, LLM_MAX_TOKENS.fetchContext);
  const precheck = await checkBalance(userId, minimum);
  if (!precheck.sufficient) return insufficientCreditResponse(request, t, precheck);

  // Get new content — either from URL or from provided text
  let newContent: string;
  let sourceLabel: string;

  if (hasUrl) {
    try {
      const res = await safeFetch(sourceUrl, {
        headers: { 'User-Agent': 'AiSedlacek/1.0 (manuscript OCR tool)' },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) {
        return NextResponse.json(
          { error: t('remoteServerStatus', { status: res.status }) },
          { status: 422 },
        );
      }
      const html = (await readBodyWithLimit(res, MAX_FETCH_BYTES)).toString('utf8');
      newContent = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (newContent.length > 30000) {
        newContent = newContent.slice(0, 30000) + '…';
      }
    } catch (err) {
      // Chyba safeFetch nese přeloženou IP („blocked address: 10.0.0.5“) nebo
      // síťový detail – klientovi by sloužila jako orákulum interního DNS.
      if (err instanceof UnsafeUrlError) {
        return NextResponse.json({ error: t('urlNotAllowed') }, { status: 422 });
      }
      console.error('[fetch-context] Stahování selhalo:', err);
      return NextResponse.json({ error: t('downloadFailed') }, { status: 422 });
    }
    if (newContent.length < 50) {
      return NextResponse.json({ error: 'Stránka neobsahuje dostatek textu' }, { status: 422 });
    }
    sourceLabel = fetchContextSourceLabel(sourceUrl);
  } else {
    newContent = text!.trim();
    sourceLabel = fetchContextSourceLabel();
  }

  const existingContext = collection.context || '';

  // Kontext se píše v jazyce rozhraní uživatele a pod stejným jazykem se uloží
  // (`contextLanguage`) – prompt ho říká výslovně, u sloučení i pro existující
  // kontext v jiném jazyce.
  const contextLanguage = contextLanguageFromRequest(request);

  // Use Claude to extract and merge context
  const client = createClaudeClient();
  let response: LlmResponse;
  {
    const hasExisting = existingContext.trim().length > 0;
    const prompt = hasExisting
      ? buildMergeContextPrompt({
          existingContext,
          sourceLabel,
          newContent,
          language: contextLanguage,
          existingLanguage: collection.contextLanguage,
        })
      : hasUrl
        ? buildContextFromUrlPrompt(sourceUrl, newContent, contextLanguage)
        : buildContextFromTextPrompt(newContent, contextLanguage);

    // Rezervace maximální ceny před voláním, vyúčtování skutečné spotřeby hned
    // po něm (BIL-1) – i když se výsledek neuloží (useknutý výstup).
    const referenceId = `fetch-context:${id}:${randomUUID()}`;
    const description = `Kontext svazku ${collection.name} ${sourceLabel}`;
    try {
      ({ result: response } = await runBilledCall(
        {
          userId,
          referenceId,
          description,
          amount: reservationCredits(
            [TEXT_MODEL],
            estimateInputTokens(prompt),
            LLM_MAX_TOKENS.fetchContext,
          ),
        },
        () =>
          createTextMessage(client, {
            model: TEXT_MODEL,
            // Sloučení dlouhého kontextu s textem z URL se do 4096 tokenů nevešlo
            // a useknutý výsledek přepsal původní kontext.
            maxTokens: LLM_MAX_TOKENS.fetchContext,
            effort: TEXT_EFFORT,
            messages: [{ role: 'user', content: prompt }],
          }),
        (r) => [
          {
            referenceId,
            description,
            model: r.model,
            inputTokens: r.inputTokens,
            outputTokens: r.outputTokens,
            collectionId: id,
          },
        ],
      ));
    } catch (err) {
      if (err instanceof InsufficientCreditError)
        return insufficientCreditResponse(request, t, err);
      // Surová chyba SDK/Prismy jen do logu, klientovi obecná lokalizovaná hláška
      return NextResponse.json({ error: publicLlmError(err, t, 'fetch-context') }, { status: 422 });
    }
  }

  const context = response.text.trim();

  // Přepsat kontext smí jen kompletní, neprázdný výstup – useknutý (max_tokens)
  // nebo prázdný výsledek by se jinak stal aktuálním kontextem svazku.
  if (response.stopReason !== 'end_turn' || context === '') {
    console.warn(
      `[fetch-context] Neúplný výstup modelu (stop_reason=${response.stopReason}, ${context.length} znaků) – kontext svazku ${id} se nemění`,
    );
    return NextResponse.json({ error: t('contextIncomplete') }, { status: 422 });
  }

  // Update URLs list only when a URL was provided
  const updatedUrls = hasUrl
    ? collection.contextUrls.includes(sourceUrl)
      ? collection.contextUrls
      : [...collection.contextUrls, sourceUrl]
    : collection.contextUrls;

  // Save to collection – předchozí kontext jde ve stejné transakci do historie verzí
  const { updated } = await withCollectionVersionRetry(() =>
    prisma.$transaction((tx) =>
      writeCollectionContext(tx, {
        collectionId: id,
        context,
        source: 'ai_import',
        model: response.model,
        data: { contextLanguage, contextUrls: updatedUrls },
      }),
    ),
  );
  if (!updated) {
    // Svazek byl během volání modelu smazán
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  // Extract structured metadata from context (fire-and-forget)
  void extractMetadata(client, context, contextLanguage, id, userId);

  return NextResponse.json({
    context,
    contextUrls: updatedUrls,
    // Jazyk, ve kterém je kontext napsaný a uložený – klient podle něj nabízí překlad
    contextLanguage,
    inputTokens: response.inputTokens,
    outputTokens: response.outputTokens,
  });
}

async function extractMetadata(
  client: ReturnType<typeof createClaudeClient>,
  context: string,
  contextLanguage: TranslationLanguage,
  collectionId: string,
  userId: string,
): Promise<void> {
  try {
    // Zadání v jazyce kontextu: česky pro český, jinak anglická varianta
    const prompt = buildContextMetadataPrompt(context, contextLanguage === 'cs' ? 'cs' : 'en');

    // I toto volání se platí (dřív bylo zadarmo) – s rezervací předem (BIL-1).
    // Bez volného kreditu se metadata přeskočí (best-effort), kontext už je uložený.
    const referenceId = `fetch-context-metadata:${collectionId}:${randomUUID()}`;
    const description = 'Metadata kontextu svazku';
    const { result: metaResponse } = await runBilledCall(
      {
        userId,
        referenceId,
        description,
        amount: reservationCredits(
          [TEXT_MODEL],
          estimateInputTokens(prompt),
          LLM_MAX_TOKENS.contextMetadata,
        ),
      },
      () =>
        createTextMessage(client, {
          model: TEXT_MODEL,
          maxTokens: LLM_MAX_TOKENS.contextMetadata,
          effort: TEXT_EFFORT,
          messages: [{ role: 'user', content: prompt }],
        }),
      (r) => [
        {
          referenceId,
          description,
          model: r.model,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          collectionId,
        },
      ],
    );

    // Vyúčtováno; odmítnutý nebo useknutý výstup se do svazku nezapisuje
    // (log bez obsahu kontextu a odpovědi).
    if (metaResponse.stopReason !== 'end_turn') {
      console.warn(
        `[fetch-context] Neúplný výstup metadat (stop_reason=${metaResponse.stopReason}, ` +
          `model=${metaResponse.model}, in=${metaResponse.inputTokens}, ` +
          `out=${metaResponse.outputTokens}) – metadata svazku ${collectionId} se nemění`,
      );
      return;
    }

    const text = metaResponse.text;
    if (!text) return;

    // Strip optional ```json code fences before parsing (LLM sometimes adds them).
    const jsonText = text
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '');
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    await prisma.collection.update({
      where: { id: collectionId },
      data: {
        title: typeof parsed.title === 'string' ? parsed.title : undefined,
        author: typeof parsed.author === 'string' ? parsed.author : undefined,
        yearFrom: typeof parsed.yearFrom === 'number' ? parsed.yearFrom : undefined,
        yearTo: typeof parsed.yearTo === 'number' ? parsed.yearTo : undefined,
        librarySignature:
          typeof parsed.librarySignature === 'string' ? parsed.librarySignature : undefined,
        abstract: typeof parsed.abstract === 'string' ? parsed.abstract : undefined,
      },
    });
    console.log(`[fetch-context] Metadata extracted for collection ${collectionId}`);
  } catch (err) {
    console.error('[fetch-context] Metadata extraction failed:', err);
  }
}
