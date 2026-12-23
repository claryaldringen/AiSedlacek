import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Charakterizační test GET /api/prompts (zdroj pro `ais prompt`): odpověď pro
// každý režim musí zůstat stejná – podle ní pracuje agentní tok CLI.

vi.mock('@/lib/infrastructure/auth-utils', () => ({
  resolveUserId: vi.fn().mockResolvedValue({ userId: 'user-1' }),
}));

import { GET } from '@/app/api/prompts/route';

async function get(query: string): Promise<{ status: number; body: unknown }> {
  const res = await GET(new NextRequest(`http://localhost/api/prompts${query}`));
  return { status: res.status, body: await res.json() };
}

describe('GET /api/prompts – přesné znění', () => {
  it.each(['', '?mode=transcribe%2Btranslate', '?mode=translate', '?mode=batch', '?mode=nic'])(
    'dotaz "%s"',
    async (query) => {
      expect(await get(query)).toMatchSnapshot();
    },
  );
});
