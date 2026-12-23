import { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';

import { prisma } from '@/lib/infrastructure/db';
import { getStorage, storageKeyFromImageUrl } from '@/lib/adapters/storage';
import { prepareImage, type ImageMediaType } from '@ai-sedlacek/ocr';
import {
  LlmStreamInterruptedError,
  createClaudeClient,
  openTextStream,
  type TextStream,
} from '@ai-sedlacek/ocr/claude';
import { releaseCreditHold, reserveCredits, settleCreditHold } from '@/lib/infrastructure/billing';
import { insufficientCreditResponse } from '@/lib/infrastructure/credit';
import { publicLlmError } from '@/lib/infrastructure/llm-errors';
import { getAuthenticatedUserId } from '@/lib/infrastructure/auth-utils';
import { getApiTranslations, getLocaleFromRequest } from '@/lib/infrastructure/api-locale';
import { chatTranslation } from '@/lib/chat-translation';
import { visibleContext, visibleGlossary } from '@/lib/visible-translation';
import { bodyErrorResponse, readJsonBody } from '@/lib/infrastructure/read-body';
import { withSharpLimit } from '@/lib/infrastructure/sharp-limit';
import {
  CHAT_SYSTEM_PROMPT,
  LLM_MAX_TOKENS,
  MAX_IMAGE_INPUT_TOKENS,
  TEXT_MODEL,
  TEXT_EFFORT,
  buildChatContextText,
  estimateInputTokens,
  reservationCredits,
} from '@ai-sedlacek/shared';

type RouteContext = { params: Promise<{ id: string }> };

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

// 100 000 znaků konverzace (MAX_TOTAL_CHARS) je v UTF-8 nejvýš ~400 kB; 1 MiB
// nechává rezervu na JSON a escapování.
const MAX_BODY_BYTES = 1024 * 1024;

export async function POST(request: NextRequest, { params }: RouteContext): Promise<Response> {
  const t = await getApiTranslations(request, 'api');

  const auth = await getAuthenticatedUserId();
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  // Tělo se stropem – limit znaků níže se dřív kontroloval až po načtení
  // libovolně velkého JSON do paměti.
  const parsedBody = await readJsonBody(request, MAX_BODY_BYTES);
  if (!parsedBody.ok) return bodyErrorResponse(parsedBody.error, t);
  const body = parsedBody.value;

  const { messages, translationLanguage } =
    (body as { messages?: ChatMessage[]; translationLanguage?: unknown }) ?? {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return Response.json({ error: t('missingMessages') }, { status: 400 });
  }

  // Bound the request so a single chat call can't burn an unbounded amount of
  // tokens (and money): cap the number of turns and the total input size.
  const MAX_MESSAGES = 50;
  const MAX_TOTAL_CHARS = 100_000;
  if (messages.length > MAX_MESSAGES) {
    return Response.json({ error: t('tooManyMessages') }, { status: 400 });
  }
  // Jen textové zprávy s povolenou rolí – pole content bloků dřív obešlo limit
  // znaků (počítal jen stringy) a role šla do API nevalidovaná.
  const valid = messages.every(
    (m: unknown) =>
      typeof m === 'object' &&
      m !== null &&
      ((m as ChatMessage).role === 'user' || (m as ChatMessage).role === 'assistant') &&
      typeof (m as ChatMessage).content === 'string' &&
      (m as ChatMessage).content.trim() !== '',
  );
  if (!valid || messages[0]!.role !== 'user') {
    return Response.json({ error: t('invalidMessages') }, { status: 400 });
  }
  const totalChars = messages.reduce((n, m) => n + m.content.length, 0);
  if (totalChars > MAX_TOTAL_CHARS) {
    return Response.json({ error: t('messageTooLong') }, { status: 400 });
  }

  // Load document with all context
  const doc = await prisma.document.findUnique({
    where: { id },
    include: {
      // Od nejstaršího – náhradní výběr překladu pro chat je tak vždy stejný
      translations: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
      glossary: true,
      page: { select: { imageUrl: true, mimeType: true, userId: true, collectionId: true } },
    },
  });

  if (!doc || doc.page.userId !== userId) {
    return Response.json({ error: t('documentNotFound') }, { status: 404 });
  }

  // Load the image for multimodal context (resize if > 5 MB)
  const storage = getStorage();
  const storagePath = storageKeyFromImageUrl(doc.page.imageUrl);
  let imageBase64: string | null = null;
  let mediaType: ImageMediaType = 'image/jpeg';
  try {
    // Stejná příprava jako u OCR: limit velikosti pro API, převod TIFF a dalších
    // nepodporovaných formátů, EXIF orientace a limit pixelů (SEC-13). Dřív se
    // TIFF poslal jako image/jpeg a API odmítlo celý chat.
    // Dekódování skenu sdílí semafor s uploady – jinak by souběžné chaty a uploady
    // mohly přesáhnout paměťový limit procesu.
    const original = await storage.read(storagePath);
    const prepared = await withSharpLimit(() => prepareImage(original));
    imageBase64 = prepared.buffer.toString('base64');
    mediaType = prepared.mediaType;
  } catch {
    // Image not available — continue without it
  }

  // Build context message. Model dostane překlad, který má uživatel zobrazený –
  // do téhož jazyka klient zapíše návrh `<update field="translation">`. Jazyk
  // z klienta platí, jen když ho dokument má (do promptu jde jen jazyk z DB).
  const translation = chatTranslation(
    doc.translations,
    translationLanguage,
    getLocaleFromRequest(request),
  );
  const contextText = buildChatContextText({
    transcription: doc.transcription,
    translation,
    // Kontext a glosář tak, jak je uživatel u tohoto překladu vidí: vlastní
    // kontext / glosář překladu, jinak dokumentu (stejné pravidlo jako panel)
    context: visibleContext(translation, doc.context),
    glossary: visibleGlossary(translation, doc.glossary),
  });

  // Build messages for Claude
  type ContentBlock =
    | { type: 'text'; text: string }
    | { type: 'image'; source: { type: 'base64'; media_type: ImageMediaType; data: string } };

  const firstUserContent: ContentBlock[] = [];
  if (imageBase64) {
    firstUserContent.push({
      type: 'image',
      source: { type: 'base64', media_type: mediaType, data: imageBase64 },
    });
  }
  firstUserContent.push({ type: 'text', text: contextText });
  firstUserContent.push({ type: 'text', text: messages[0]!.content });

  const claudeMessages: { role: 'user' | 'assistant'; content: string | ContentBlock[] }[] = [
    { role: 'user', content: firstUserContent },
  ];

  // Add remaining conversation history
  for (let i = 1; i < messages.length; i++) {
    claudeMessages.push({ role: messages[i]!.role, content: messages[i]!.content });
  }

  // Rezervace maximální ceny odpovědi před voláním modelu (BIL-1): odhad vstupu
  // (systémový prompt, kontext dokumentu, konverzace, obrázek) + celý max_tokens.
  // Bez volného kreditu se model nezavolá. Klíč je unikátní pro každý request –
  // chat se neopakuje automaticky, každé odeslání je nová placená operace.
  const referenceId = `chat:${id}:${randomUUID()}`;
  const reservation = await reserveCredits({
    userId,
    referenceId,
    description: `Chat s dokumentem ${id}`,
    amount: reservationCredits(
      [TEXT_MODEL],
      estimateInputTokens(
        [CHAT_SYSTEM_PROMPT, contextText, ...messages.map((m) => m.content)].join('\n'),
      ) + (imageBase64 ? MAX_IMAGE_INPUT_TOKENS : 0),
      LLM_MAX_TOKENS.chat,
    ),
  });
  if (!reservation.ok) {
    return insufficientCreditResponse(request, t, reservation);
  }
  const hold = reservation.hold;

  // Stream response
  const client = createClaudeClient();
  const encoder = new TextEncoder();

  // Klient může spojení kdykoli zavřít – pak enqueue/close vyhodí výjimku. Příznak
  // `closed` chrání zápisy do streamu a cancel() zastaví generování, aby model
  // nepsal (a my neplatili) text, který už nikdo nečte.
  let closed = false;
  let anthropicStream: TextStream | null = null;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: Record<string, unknown>): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          // Stream už je zavřený (klient odešel) – další zápisy přeskočíme.
          closed = true;
          anthropicStream?.abort();
        }
      };

      // Spotřeba se účtuje nejvýš jednou – ani selhání účtování v hlavní cestě
      // nesmí vést k druhému (částečnému) stržení v chybové cestě. Vyúčtování
      // uzavře rezervaci; nevyužitá část se vrací (BIL-1). Vrací skutečně
      // odečtené kredity – UI je ukáže jako cenu chatu (může být méně než cena
      // podle tokenů, když volný kredit nestačil – přesah nese provozovatel).
      let charged = false;
      const charge = async (
        inputTokens: number,
        outputTokens: number,
        model: string,
        description: string,
      ): Promise<number> => {
        if (charged) return 0;
        charged = true;
        try {
          const settled = await settleCreditHold(hold, [
            {
              referenceId,
              description,
              model,
              inputTokens,
              outputTokens,
              collectionId: doc.page.collectionId,
            },
          ]);
          return settled.charged;
        } catch (billingErr) {
          await releaseCreditHold(hold).catch(() => false);
          throw billingErr;
        }
      };

      try {
        // Bez limitu ticha – stream ukončuje klient (cancel → abort). Výstup
        // přerušené odpovědi se odhaduje z textu, který už klientovi odešel.
        const messageStream = openTextStream(
          client,
          {
            model: TEXT_MODEL,
            // Stejný limit, se kterým počítá rezervace (LLM_MAX_TOKENS.chat)
            maxTokens: LLM_MAX_TOKENS.chat,
            effort: TEXT_EFFORT,
            system: CHAT_SYSTEM_PROMPT,
            messages: claudeMessages,
          },
          {
            logTag: '[Chat]',
            partialOutputFrom: 'stream',
            onText: (text) => send({ type: 'text', text }),
          },
        );
        anthropicStream = messageStream;

        const finalMsg = await messageStream.finalMessage;
        const usage = {
          inputTokens: finalMsg.usage.input_tokens,
          outputTokens: finalMsg.usage.output_tokens,
          model: finalMsg.model,
        };

        const chargedCredits = await charge(
          finalMsg.usage.input_tokens,
          finalMsg.usage.output_tokens,
          finalMsg.model,
          `Chat s dokumentem ${id}`,
        );

        // Spotřeba je vyúčtovaná (API ji účtuje i u odmítnutí a useknutí) – teprve
        // teď se vyhodnotí, jak odpověď skončila.
        if (finalMsg.stop_reason === 'refusal') {
          // Odmítnutí: klient dostane srozumitelnou hlášku místo (případně
          // rozepsaného) textu; `reason` mu říká, že rozepsanou odpověď má zahodit,
          // aby z ní nenabízel návrh úpravy dokumentu. Starší klient pole ignoruje.
          console.warn(
            `[Chat] Model odmítl odpovědět: model=${usage.model} ` +
              `in=${usage.inputTokens} out=${usage.outputTokens}`,
          );
          send({
            type: 'error',
            error: t('chatRefused'),
            reason: 'refusal',
            usage,
            chargedCredits,
          });
        } else if (
          finalMsg.stop_reason === 'max_tokens' ||
          finalMsg.stop_reason === 'model_context_window_exceeded'
        ) {
          // Useknutá odpověď: odeslaný text zůstává, klient k němu připíše poznámku.
          console.warn(
            `[Chat] Odpověď useknuta (${finalMsg.stop_reason}): model=${usage.model} ` +
              `in=${usage.inputTokens} out=${usage.outputTokens}`,
          );
          send({ type: 'done', usage, chargedCredits, truncated: true });
        } else {
          send({ type: 'done', usage, chargedCredits });
        }
      } catch (err) {
        // Přerušená odpověď (klient zavřel spojení, chyba API uprostřed streamu) už
        // stála peníze – naúčtujeme spotřebu, která vznikla: nese ji
        // `LlmStreamInterruptedError` (vstup a model z message_start, výstup
        // z posledního message_delta nebo odhadem z odeslaného textu, nejvýš
        // limit volání). Známá mezera: thinking přerušené odpovědi se z proudu
        // změřit nedá a neúčtuje se – uživatel nezaplatí víc, než prokazatelně
        // spotřeboval. Chyba před message_start přijde beze změny – žádná
        // spotřeba nevznikla.
        const interrupted = err instanceof LlmStreamInterruptedError ? err : null;
        // Částečná spotřeba, kterou se podařilo vyúčtovat – klient ji přičte k ceně
        let partialCharge: Record<string, unknown> = {};
        if (interrupted && !charged) {
          const { partial } = interrupted;
          console.warn(
            `[Chat] Odpověď přerušena (${closed ? 'klient zavřel spojení' : 'chyba'}) – ` +
              `účtuji částečnou spotřebu: model=${partial.model} ` +
              `in=${partial.inputTokens} out=${partial.outputTokens}`,
          );
          try {
            const chargedCredits = await charge(
              partial.inputTokens,
              partial.outputTokens,
              partial.model,
              `Chat s dokumentem ${id} (přerušeno)`,
            );
            partialCharge = {
              usage: {
                inputTokens: partial.inputTokens,
                outputTokens: partial.outputTokens,
                model: partial.model,
              },
              chargedCredits,
            };
          } catch (billingErr) {
            console.error('[Chat] Částečnou spotřebu se nepodařilo naúčtovat:', billingErr);
          }
        }

        // Surová chyba SDK/Prismy jen do logu, klientovi obecná lokalizovaná hláška
        send({
          type: 'error',
          error: publicLlmError(interrupted ? interrupted.cause : err, t, 'Chat'),
          ...partialCharge,
        });
      } finally {
        // Rezervace, kterou nic nevyúčtovalo (chyba před message_start, selhání
        // účtování), se uvolní – jinak by blokovala kredit až do vypršení.
        if (!charged) {
          await releaseCreditHold(hold).catch((releaseErr: unknown) => {
            console.error('[Chat] Uvolnění rezervace selhalo:', releaseErr);
          });
        }
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // Stream už mezitím zavřel klient.
          }
        }
      }
    },
    cancel() {
      closed = true;
      anthropicStream?.abort();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
