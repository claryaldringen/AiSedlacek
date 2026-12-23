import { describe, it, expect, vi, beforeEach } from 'vitest';

// Zneplatnění session po změně hesla (jwt callback) a úklid neověřeného hesla
// při propojení OAuth účtu (events.linkAccount) – obojí brání převzetí účtu
// přes registraci cizí adresy.

const mockUserFindUnique = vi.fn();
const mockUserUpdate = vi.fn();
const mockApiTokenDeleteMany = vi.fn();
const mockCliCodeDeleteMany = vi.fn();
const mockQueryRaw = vi.fn();
const mockVerificationDeleteMany = vi.fn();
const mockResetDeleteMany = vi.fn();
vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
      update: (...args: unknown[]) => mockUserUpdate(...args),
    },
    apiToken: { deleteMany: (...args: unknown[]) => mockApiTokenDeleteMany(...args) },
    cliAuthCode: { deleteMany: (...args: unknown[]) => mockCliCodeDeleteMany(...args) },
    verificationToken: {
      deleteMany: (...args: unknown[]) => mockVerificationDeleteMany(...args),
    },
    passwordResetToken: { deleteMany: (...args: unknown[]) => mockResetDeleteMany(...args) },
    $transaction: (arg: unknown[] | ((tx: unknown) => unknown)) =>
      typeof arg === 'function' ? arg({ $queryRaw: mockQueryRaw }) : Promise.all(arg),
  },
}));
vi.mock('bcryptjs', () => ({ default: { compare: vi.fn(), hashSync: () => 'dummy-hash' } }));

type JwtToken = Record<string, unknown>;
interface AuthConfig {
  callbacks: {
    jwt: (args: { token: JwtToken; user?: { id: string } }) => Promise<JwtToken | null>;
  };
  events: { linkAccount: (args: { user: { id?: string } }) => Promise<void> };
}
let config: AuthConfig;
vi.mock('next-auth', () => ({
  default: vi.fn((cfg: AuthConfig) => {
    config = cfg;
    return { handlers: {}, signIn: vi.fn(), signOut: vi.fn(), auth: vi.fn() };
  }),
  CredentialsSignin: class extends Error {},
}));
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: vi.fn() }));
vi.mock('next-auth/providers/google', () => ({ default: vi.fn() }));
vi.mock('next-auth/providers/github', () => ({ default: vi.fn() }));
vi.mock('next-auth/providers/credentials', () => ({ default: vi.fn() }));

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  await import('@/lib/auth');
});

describe('jwt callback – session zneplatněná změnou hesla', () => {
  const MINUTE = 60 * 1000;

  it('při přihlášení zapíše čas vydání', async () => {
    const token = await config.callbacks.jwt({ token: {}, user: { id: 'u1' } });

    expect(token).toMatchObject({ id: 'u1' });
    expect(typeof token?.['authAt']).toBe('number');
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  it('čerstvě zkontrolovaný token do DB nechodí', async () => {
    const token = { id: 'u1', authAt: Date.now(), checkedAt: Date.now() };

    expect(await config.callbacks.jwt({ token })).toBe(token);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  it('odmítne session vydanou před změnou hesla', async () => {
    mockUserFindUnique.mockResolvedValue({ passwordChangedAt: new Date() });
    const token = {
      id: 'u1',
      authAt: Date.now() - 60 * MINUTE,
      checkedAt: Date.now() - 5 * MINUTE,
    };

    expect(await config.callbacks.jwt({ token })).toBeNull();
  });

  it('odmítne i starší session bez času vydání, pokud se heslo někdy měnilo', async () => {
    mockUserFindUnique.mockResolvedValue({ passwordChangedAt: new Date('2026-01-01') });

    expect(await config.callbacks.jwt({ token: { id: 'u1' } })).toBeNull();
  });

  it('ponechá session vydanou po změně hesla a starší session uživatele bez změny hesla', async () => {
    mockUserFindUnique.mockResolvedValue({ passwordChangedAt: new Date(Date.now() - 60 * MINUTE) });
    const fresh = { id: 'u1', authAt: Date.now() - 10 * MINUTE, checkedAt: 0 };
    expect(await config.callbacks.jwt({ token: fresh })).toMatchObject({ id: 'u1' });

    mockUserFindUnique.mockResolvedValue({ passwordChangedAt: null });
    expect(await config.callbacks.jwt({ token: { id: 'u1' } })).toMatchObject({ id: 'u1' });
  });

  it('odmítne session smazaného uživatele', async () => {
    mockUserFindUnique.mockResolvedValue(null);

    expect(await config.callbacks.jwt({ token: { id: 'gone' } })).toBeNull();
  });
});

describe('events.linkAccount – OAuth propojený s neověřeným účtem', () => {
  it('zruší heslo nastavené před ověřením e-mailu i tokeny a e-mail označí za ověřený', async () => {
    // Útočník zaregistroval adresu oběti se svým heslem; oběť se přihlásí přes Google.
    mockUserFindUnique.mockResolvedValue({
      emailVerified: null,
      email: 'obet@example.com',
      password: 'hash-utocnika',
    });

    await config.events.linkAccount({ user: { id: 'u1' } });

    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: {
        password: null,
        emailVerified: expect.any(Date),
        passwordChangedAt: expect.any(Date),
      },
    });
    expect(mockApiTokenDeleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(mockCliCodeDeleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(mockVerificationDeleteMany).toHaveBeenCalledWith({
      where: { identifier: 'obet@example.com' },
    });
    expect(mockResetDeleteMany).toHaveBeenCalledWith({ where: { email: 'obet@example.com' } });
  });

  it('účtu bez hesla (jen OAuth) jen ověří e-mail – tokeny CLI ani session neruší', async () => {
    mockUserFindUnique.mockResolvedValue({
      emailVerified: null,
      email: 'a@example.com',
      password: null,
    });

    await config.events.linkAccount({ user: { id: 'u1' } });

    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { emailVerified: expect.any(Date) },
    });
    expect(mockApiTokenDeleteMany).not.toHaveBeenCalled();
  });

  it('ověřenému účtu heslo nechá', async () => {
    mockUserFindUnique.mockResolvedValue({ emailVerified: new Date(), email: 'a@example.com' });

    await config.events.linkAccount({ user: { id: 'u1' } });

    expect(mockUserUpdate).not.toHaveBeenCalled();
    expect(mockApiTokenDeleteMany).not.toHaveBeenCalled();
  });
});

describe('withFreshUser – vydávání API tokenů ze session', () => {
  async function run(session: unknown, row: unknown): Promise<string> {
    const mod = (await import('@/lib/auth')) as unknown as {
      auth: ReturnType<typeof vi.fn>;
      withFreshUser: (fn: (tx: unknown, userId: string) => Promise<string>) => Promise<string>;
    };
    mod.auth.mockResolvedValue(session);
    mockQueryRaw.mockResolvedValue(row ? [row] : []);
    return mod.withFreshUser(async (_tx, userId) => {
      issued();
      return userId;
    });
  }
  const issued = vi.fn();

  it('platná session projde a řádek uživatele se zamkne', async () => {
    await expect(
      run({ user: { id: 'u1' }, authAt: 2000 }, { passwordChangedAt: new Date(1000) }),
    ).resolves.toBe('u1');

    expect(issued).toHaveBeenCalledTimes(1);
    expect((mockQueryRaw.mock.calls[0]![0] as string[]).join('?')).toContain('FOR UPDATE');
  });

  it('session starší než změna hesla nic nevydá, i když ji jwt cache ještě drží', async () => {
    await expect(
      run({ user: { id: 'u1' }, authAt: 1000 }, { passwordChangedAt: new Date(2000) }),
    ).rejects.toThrow('UNAUTHORIZED');

    expect(issued).not.toHaveBeenCalled();
  });

  it('bez session nebo bez uživatele nic nevydá', async () => {
    await expect(run(null, null)).rejects.toThrow('UNAUTHORIZED');
    await expect(run({ user: { id: 'u1' }, authAt: 1000 }, null)).rejects.toThrow('UNAUTHORIZED');

    expect(issued).not.toHaveBeenCalled();
  });
});
