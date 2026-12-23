import { NextRequest, NextResponse } from 'next/server';
import {
  isTranslationLanguage,
  ocrBatchSystemPrompt,
  ocrSystemPrompt,
  ocrUserPrompt,
  type OcrPromptMode,
} from '@ai-sedlacek/shared';
import { resolveUserId } from '@/lib/infrastructure/auth-utils';

/**
 * Prompty OCR tak, jak je posílá worker (zdroj pro `ais prompt`): `prompt` je
 * systémový prompt režimu, `userPrompt` uživatelský pokyn téhož režimu pro
 * jazyk překladu `?language=` (výchozí `cs`) – v režimu `translate` žádá
 * překlad, ne přepis.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await resolveUserId(request);
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('mode') ?? 'transcribe+translate';

  // Jazyk se vkládá do promptu – jen ze seznamu jazyků překladu
  const rawLanguage = searchParams.get('language');
  if (rawLanguage !== null && !isTranslationLanguage(rawLanguage)) {
    return NextResponse.json({ error: `Nepodporovaný jazyk: ${rawLanguage}` }, { status: 400 });
  }
  const language = rawLanguage ?? 'cs';

  const prompts: Record<string, { system: string; promptMode: OcrPromptMode }> = {
    'transcribe+translate': {
      system: ocrSystemPrompt('transcribe+translate'),
      promptMode: 'transcribe+translate',
    },
    translate: { system: ocrSystemPrompt('translate'), promptMode: 'translate' },
    batch: {
      system: ocrBatchSystemPrompt('transcribe+translate'),
      promptMode: 'transcribe+translate',
    },
  };

  const selected = prompts[mode];
  if (!selected) {
    return NextResponse.json(
      { error: `Neznámý režim: ${mode}. Dostupné: ${Object.keys(prompts).join(', ')}` },
      { status: 400 },
    );
  }

  return NextResponse.json({
    mode,
    prompt: selected.system,
    userPrompt: ocrUserPrompt(language, selected.promptMode),
    availableModes: Object.keys(prompts),
  });
}
