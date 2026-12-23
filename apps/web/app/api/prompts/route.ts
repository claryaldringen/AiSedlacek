import { NextRequest, NextResponse } from 'next/server';
import { ocrBatchSystemPrompt, ocrSystemPrompt } from '@ai-sedlacek/shared';
import { resolveUserId } from '@/lib/infrastructure/auth-utils';

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await resolveUserId(request);
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('mode') ?? 'transcribe+translate';

  const prompts: Record<string, string> = {
    'transcribe+translate': ocrSystemPrompt('transcribe+translate'),
    translate: ocrSystemPrompt('translate'),
    batch: ocrBatchSystemPrompt('transcribe+translate'),
  };

  const prompt = prompts[mode];
  if (!prompt) {
    return NextResponse.json(
      { error: `Neznámý režim: ${mode}. Dostupné: ${Object.keys(prompts).join(', ')}` },
      { status: 400 },
    );
  }

  return NextResponse.json({
    mode,
    prompt,
    availableModes: Object.keys(prompts),
  });
}
