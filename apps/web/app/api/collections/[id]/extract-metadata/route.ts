import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/infrastructure/db';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { InsufficientCreditError, runBilledCall } from '@/lib/infrastructure/billing';
import { insufficientCreditResponse } from '@/lib/infrastructure/credit';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { createClaudeClient, createTextMessage, type LlmResponse } from '@ai-sedlacek/ocr/claude';
import {
  LLM_MAX_TOKENS,
  TEXT_MODEL,
  TEXT_EFFORT,
  buildContextMetadataPrompt,
  estimateInputTokens,
  reservationCredits,
} from '@ai-sedlacek/shared';

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Extract structured metadata from the collection's existing context using Claude.
 * Updates title, author, yearFrom, yearTo, librarySignature, abstract.
 */
export async function POST(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  const collection = await prisma.collection.findUnique({
    where: { id },
    select: { id: true, userId: true, context: true, name: true },
  });

  if (!collection || collection.userId !== userId) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  if (!collection.context || collection.context.trim().length === 0) {
    return NextResponse.json({ error: t('collectionHasNoContext') }, { status: 400 });
  }

  // Whitelist locale (it gets interpolated into the prompt) to avoid injection.
  const rawLocale =
    request.headers.get('X-Locale') ||
    request.headers.get('Accept-Language')?.split(',')[0]?.split('-')[0] ||
    'cs';
  const locale = rawLocale === 'cs' || rawLocale === 'en' ? rawLocale : 'cs';

  const prompt = buildContextMetadataPrompt(collection.context, locale);

  // Rezervace maximální ceny před voláním, vyúčtování hned po něm – bez ohledu
  // na to, jak dopadne parsování níže (BIL-1). Bez volného kreditu 402.
  const client = createClaudeClient();
  const referenceId = `extract-metadata:${id}:${randomUUID()}`;
  const description = `Metadata svazku ${collection.name}`;
  let response: LlmResponse;
  try {
    ({ result: response } = await runBilledCall(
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
          collectionId: id,
        },
      ],
    ));
  } catch (err) {
    if (err instanceof InsufficientCreditError) return insufficientCreditResponse(request, t, err);
    throw err;
  }

  // Spotřeba je vyúčtovaná. Odmítnutý (refusal) nebo useknutý (max_tokens) výstup
  // se do svazku nezapisuje – ani kdyby se z něj podařilo něco naparsovat.
  // Log bez obsahu kontextu a odpovědi.
  if (response.stopReason !== 'end_turn') {
    console.warn(
      `[extract-metadata] Neúplný výstup modelu (stop_reason=${response.stopReason}, ` +
        `model=${response.model}, in=${response.inputTokens}, out=${response.outputTokens}) ` +
        `– metadata svazku ${id} se nemění`,
    );
    return NextResponse.json({ error: t('metadataIncomplete') }, { status: 422 });
  }

  const text = response.text;
  if (!text) {
    return NextResponse.json({ error: t('aiNoResult') }, { status: 500 });
  }

  let parsed: Record<string, unknown>;
  try {
    // Strip optional ```json code fences before parsing.
    const jsonText = text
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '');
    parsed = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: t('aiParseError') }, { status: 500 });
  }

  const metadata = {
    title: typeof parsed.title === 'string' ? parsed.title : null,
    author: typeof parsed.author === 'string' ? parsed.author : null,
    yearFrom: Number.isInteger(parsed.yearFrom) ? (parsed.yearFrom as number) : null,
    yearTo: Number.isInteger(parsed.yearTo) ? (parsed.yearTo as number) : null,
    librarySignature: typeof parsed.librarySignature === 'string' ? parsed.librarySignature : null,
    abstract: typeof parsed.abstract === 'string' ? parsed.abstract : null,
  };

  await prisma.collection.update({
    where: { id },
    data: metadata,
  });

  return NextResponse.json(metadata);
}
