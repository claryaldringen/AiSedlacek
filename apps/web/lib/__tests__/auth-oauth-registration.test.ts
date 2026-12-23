import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Registrace v NextAuth: poskytovatel bez klíčů plnil v produkci log chybou
// `"client.client_id" must be a string`.

interface Config {
  providers: { id: string; options?: Record<string, unknown> }[];
}
let config: Config;

vi.mock('@/lib/infrastructure/db', () => ({ prisma: {} }));
vi.mock('bcryptjs', () => ({ default: { compare: vi.fn(), hashSync: () => 'dummy-hash' } }));
vi.mock('next-auth', () => ({
  default: vi.fn((cfg: Config) => {
    config = cfg;
    return { handlers: {}, signIn: vi.fn(), signOut: vi.fn(), auth: vi.fn() };
  }),
  CredentialsSignin: class extends Error {},
}));
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: vi.fn() }));
vi.mock('next-auth/providers/google', () => ({
  default: (options: Record<string, unknown>) => ({ id: 'google', options }),
}));
vi.mock('next-auth/providers/github', () => ({
  default: (options: Record<string, unknown>) => ({ id: 'github', options }),
}));
vi.mock('next-auth/providers/credentials', () => ({
  default: () => ({ id: 'credentials' }),
}));

const GOOGLE = { GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret' };
const GITHUB = { GITHUB_CLIENT_ID: 'gh-id', GITHUB_CLIENT_SECRET: 'gh-secret' };

describe('lib/auth – registrace OAuth poskytovatelů', () => {
  async function registered(env: Record<string, string>): Promise<Config['providers']> {
    for (const name of [...Object.keys(GOOGLE), ...Object.keys(GITHUB)]) {
      vi.stubEnv(name, env[name] ?? '');
    }
    vi.resetModules();
    await import('@/lib/auth');
    return config.providers;
  }

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it('bez klíčů zůstane jen přihlášení heslem', async () => {
    expect((await registered({})).map((p) => p.id)).toEqual(['credentials']);
  });

  it('produkční stav – Google s klíči, GitHub bez nich se neregistruje', async () => {
    const providers = await registered(GOOGLE);
    expect(providers.map((p) => p.id)).toEqual(['google', 'credentials']);
    expect(providers[0]?.options).toEqual({
      clientId: 'g-id',
      clientSecret: 'g-secret',
      allowDangerousEmailAccountLinking: true,
    });
  });

  it('GitHub jen s id (bez secretu) se neregistruje', async () => {
    const providers = await registered({ ...GOOGLE, GITHUB_CLIENT_ID: 'gh-id' });
    expect(providers.map((p) => p.id)).toEqual(['google', 'credentials']);
  });

  it('oba poskytovatelé s klíči se registrují', async () => {
    const providers = await registered({ ...GOOGLE, ...GITHUB });
    expect(providers.map((p) => p.id)).toEqual(['google', 'github', 'credentials']);
    expect(providers[1]?.options).toEqual({ clientId: 'gh-id', clientSecret: 'gh-secret' });
  });
});
