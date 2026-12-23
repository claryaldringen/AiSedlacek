import { createHash } from 'node:crypto';
import NextAuth, { CredentialsSignin } from 'next-auth';
import { PrismaAdapter } from '@auth/prisma-adapter';
import Google from 'next-auth/providers/google';
import GitHub from 'next-auth/providers/github';
import Credentials from 'next-auth/providers/credentials';
import type { Provider } from 'next-auth/providers';
import bcrypt from 'bcryptjs';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/infrastructure/db';
import { oauthCredentials } from '@/lib/oauth-providers';
import {
  rateLimit,
  releaseRateLimit,
  resetRateLimit,
  clientIp,
} from '@/lib/infrastructure/rate-limit';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
/** Neúspěšné pokusy z jedné IP (online brute-force hesel napříč účty). */
const LOGIN_MAX_FAILURES_PER_IP = 30;
/**
 * Neúspěšné pokusy na jeden účet z jedné IP (brute-force hesla konkrétního
 * účtu). Váže se na dvojici IP + e-mail – limit jen podle e-mailu by komukoli
 * dovolil deseti špatnými hesly za čtvrt hodiny trvale zamknout cizí účet.
 */
const LOGIN_MAX_FAILURES_PER_ACCOUNT = 10;
/** Neúspěšné pokusy na jeden účet ze všech IP (distribuovaný brute-force). */
const LOGIN_MAX_FAILURES_PER_ACCOUNT_GLOBAL = 100;
/**
 * Všechny pokusy z jedné IP (i úspěšné) – jen pojistka proti bcrypt DoS
 * s platným heslem; štědrá, aby nezablokovala sdílenou IP (NAT knihovny).
 */
const LOGIN_MAX_ATTEMPTS_PER_IP = 200;

/**
 * Překročený limit přihlášení. NextAuth předá `code` klientovi (signIn vrací
 * `{ error: 'CredentialsSignin', code: 'rate_limited' }`), takže login stránka
 * ukáže „zkuste to za chvíli" místo „špatné heslo".
 */
export class LoginRateLimitedError extends CredentialsSignin {
  override code = 'rate_limited';
}

/**
 * Správné heslo, ale neověřený e-mail. Kód dostane jen ten, kdo heslo zná,
 * takže neprozrazuje existenci účtu (dřív to zjišťoval veřejný endpoint
 * `check-verification`).
 */
export class EmailNotVerifiedError extends CredentialsSignin {
  override code = 'email_not_verified';
}

/**
 * Hash pro porovnání u neexistujícího účtu – bcrypt tak běží vždy a doba
 * odpovědi neprozradí, jestli e-mail v systému je.
 */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('dummy-password-for-timing', 12);

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

/**
 * Dokončí ověření e-mailu: token z odkazu v e-mailu musí patřit k adrese
 * uživatele a nesmí být prošlý. Volá se až po kontrole hesla – účet tak ověří
 * jen ten, kdo má přístup do schránky A zároveň zná heslo účtu. Samotné
 * otevření odkazu (i automatické, poštovní bránou) nic nemění a útočník, který
 * cizí adresu zaregistroval se svým heslem, se k účtu nedostane, ani když oběť
 * na odkaz klikne.
 */
async function verifyEmailWithToken(email: string, rawToken: string): Promise<boolean> {
  const record = await prisma.verificationToken.findFirst({
    where: { identifier: email, token: sha256Hex(rawToken) },
  });
  if (!record || record.expires < new Date()) return false;
  await prisma.$transaction([
    prisma.user.update({ where: { email }, data: { emailVerified: new Date() } }),
    prisma.verificationToken.deleteMany({ where: { identifier: email } }),
  ]);
  return true;
}

/** Uživatel se zadaným e-mailem, jen pokud sedí heslo (účty jen přes OAuth heslo nemají). */
async function findUserByPassword(
  email: string,
  password: string,
): Promise<{
  id: string;
  name: string | null;
  email: string | null;
  image: string | null;
  emailVerified: Date | null;
} | null> {
  const user = await prisma.user.findUnique({ where: { email } });
  const matches = await bcrypt.compare(password, user?.password ?? DUMMY_PASSWORD_HASH);
  return user?.password && matches ? user : null;
}

/**
 * Ověření e-mailu a hesla s limitem pokusů. Počítají se jen neúspěšné pokusy
 * (úspěch započtený pokus vrátí a vynuluje počítadlo účtu) – jinak by útočník
 * znalý e-mailu oběť zablokoval a sdílená IP by zablokovala všechny za ní.
 * Neúspěch se počítá stejně pro existující i neexistující účet, limit tak
 * neprozrazuje existenci účtu.
 */
export async function authorizeCredentials(
  credentials: Partial<Record<string, unknown>> | undefined,
  request: Request,
): Promise<{ id: string; name: string | null; email: string | null; image: string | null } | null> {
  const email = credentials?.['email'];
  const password = credentials?.['password'];
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return null;
  }
  const normalizedEmail = email.toLowerCase().trim();
  // E-mail má max. 254 znaků; bcrypt stejně čte jen prvních 72 bajtů hesla.
  if (normalizedEmail.length > 254 || password.length > 1024) return null;

  const ip = clientIp(request);
  const ipFailuresKey = `login:ip:${ip}`;
  // Klíč účtu je hash (pevná délka, e-mail volí klient).
  const emailKey = createHash('sha256').update(normalizedEmail).digest('base64url');
  const accountFailuresKey = `login:email:${emailKey}:${ip}`;
  const accountGlobalFailuresKey = `login:email-all:${emailKey}`;

  if (!rateLimit(`login:attempts:${ip}`, LOGIN_MAX_ATTEMPTS_PER_IP, LOGIN_WINDOW_MS).ok) {
    throw new LoginRateLimitedError();
  }
  // Neúspěch započteme dopředu, synchronně před bcryptem – souběžné requesty
  // tak nemůžou všechny projít kontrolou dřív, než se zapíše první neúspěch.
  // IP napřed: po jejím vyčerpání se klíč účtu vůbec nezakládá, takže rotace
  // e-mailů z jedné IP nezvětšuje mapu limiteru.
  const ipFailure = rateLimit(ipFailuresKey, LOGIN_MAX_FAILURES_PER_IP, LOGIN_WINDOW_MS);
  if (!ipFailure.ok) {
    throw new LoginRateLimitedError();
  }
  const accountFailure = rateLimit(
    accountFailuresKey,
    LOGIN_MAX_FAILURES_PER_ACCOUNT,
    LOGIN_WINDOW_MS,
  );
  if (!accountFailure.ok) {
    releaseRateLimit(ipFailuresKey, ipFailure.windowId); // heslo se nezkoušelo
    throw new LoginRateLimitedError();
  }
  const accountGlobalFailure = rateLimit(
    accountGlobalFailuresKey,
    LOGIN_MAX_FAILURES_PER_ACCOUNT_GLOBAL,
    LOGIN_WINDOW_MS,
  );
  if (!accountGlobalFailure.ok) {
    releaseRateLimit(ipFailuresKey, ipFailure.windowId);
    releaseRateLimit(accountFailuresKey, accountFailure.windowId);
    throw new LoginRateLimitedError();
  }

  const user = await findUserByPassword(normalizedEmail, password).catch((err: unknown) => {
    // Výpadek DB není špatné heslo – nezamykat účet kvůli opakovaným pokusům.
    releaseRateLimit(ipFailuresKey, ipFailure.windowId);
    releaseRateLimit(accountFailuresKey, accountFailure.windowId);
    releaseRateLimit(accountGlobalFailuresKey, accountGlobalFailure.windowId);
    throw err;
  });
  // Neúspěch zůstává započtený; správné heslo se mezi neúspěchy nepočítá.
  if (!user) return null;
  releaseRateLimit(ipFailuresKey, ipFailure.windowId);
  resetRateLimit(accountFailuresKey);
  // Globální počítadlo účtu se jen vrací o tento pokus – úspěch majitele
  // nemá mazat neúspěchy z jiných IP.
  releaseRateLimit(accountGlobalFailuresKey, accountGlobalFailure.windowId);

  if (!user.emailVerified) {
    const verifyToken = credentials?.['verifyToken'];
    const verified =
      typeof verifyToken === 'string' &&
      verifyToken.length > 0 &&
      verifyToken.length <= 256 &&
      (await verifyEmailWithToken(normalizedEmail, verifyToken));
    if (!verified) throw new EmailNotVerifiedError();
  }

  return { id: user.id, name: user.name, email: user.email, image: user.image };
}

/**
 * OAuth poskytovatelé, kteří mají v prostředí oba klíče. Poskytovatel bez klíčů
 * se neregistruje – jinak ho Auth.js přijme a každý pokus o přihlášení skončí
 * v logu chybou `"client.client_id" must be a string`. Přihlašovací stránka
 * se řídí stejným seznamem (`enabledOAuthProviders`).
 */
function oauthProviders(): Provider[] {
  const providers: Provider[] = [];
  const google = oauthCredentials('google');
  if (google) {
    providers.push(Google({ ...google, allowDangerousEmailAccountLinking: true }));
  }
  const github = oauthCredentials('github');
  if (github) {
    providers.push(GitHub({ ...github }));
  }
  return providers;
}

/** Jak často se u session ověřuje, že nebyla zneplatněna změnou hesla. */
const SESSION_RECHECK_MS = 60 * 1000;

const nextAuth = NextAuth({
  adapter: PrismaAdapter(prisma),
  session: { strategy: 'jwt', maxAge: 30 * 24 * 60 * 60 },
  pages: {
    signIn: '/login',
  },
  providers: [
    ...oauthProviders(),
    Credentials({
      name: 'Email',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Heslo', type: 'password' },
      },
      authorize: (credentials, request) => authorizeCredentials(credentials, request),
    }),
  ],
  events: {
    // Propojení OAuth účtu s existujícím uživatelem (Google podle e-mailu).
    // Pokud ten uživatel svůj e-mail nikdy neověřil, heslo u něj mohl nastavit
    // kdokoli (registrace adresu neověřuje předem) – po propojení by se jím
    // dalo do účtu přihlásit. Heslo i tokeny proto zrušit; e-mail potvrdil
    // poskytovatel OAuth.
    async linkAccount({ user }) {
      if (!user.id) return;
      const existing = await prisma.user.findUnique({
        where: { id: user.id },
        select: { emailVerified: true, email: true, password: true },
      });
      if (!existing || existing.emailVerified) return;
      // Účet bez hesla (založený jen přes OAuth) nikdo „předregistrovat“ nemohl –
      // není co uklízet, mazat mu tokeny CLI a odhlašovat zařízení by jen škodilo.
      if (existing.password === null) {
        await prisma.user.update({
          where: { id: user.id },
          data: { emailVerified: new Date() },
        });
        return;
      }
      await prisma.$transaction([
        prisma.user.update({
          where: { id: user.id },
          data: { password: null, emailVerified: new Date(), passwordChangedAt: new Date() },
        }),
        prisma.apiToken.deleteMany({ where: { userId: user.id } }),
        prisma.cliAuthCode.deleteMany({ where: { userId: user.id } }),
        prisma.verificationToken.deleteMany({ where: { identifier: existing.email } }),
        prisma.passwordResetToken.deleteMany({ where: { email: existing.email } }),
      ]);
    },
  },
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        token['authAt'] = Date.now();
        token['checkedAt'] = Date.now();
        return token;
      }
      // Session vydaná před změnou hesla (reset) už neplatí – jinak by reset
      // hesla neodstřihl toho, kdo se k účtu dostal. Kontrola jde do DB nejvýš
      // jednou za SESSION_RECHECK_MS na token.
      const userId = typeof token.id === 'string' ? token.id : null;
      const checkedAt = typeof token['checkedAt'] === 'number' ? token['checkedAt'] : 0;
      if (userId && Date.now() - checkedAt > SESSION_RECHECK_MS) {
        const row = await prisma.user.findUnique({
          where: { id: userId },
          select: { passwordChangedAt: true },
        });
        if (!row) return null;
        const authAt = typeof token['authAt'] === 'number' ? token['authAt'] : 0;
        if (row.passwordChangedAt && row.passwordChangedAt.getTime() > authAt) return null;
        token['checkedAt'] = Date.now();
      }
      return token;
    },
    session({ session, token }) {
      if (session.user && token.id) {
        session.user.id = token.id as string;
      }
      // Čas přihlášení pro `withFreshUser` (vydávání API tokenů).
      (session as { authAt?: number }).authAt =
        typeof token['authAt'] === 'number' ? token['authAt'] : 0;
      return session;
    },
  },
});

/* eslint-disable @typescript-eslint/no-explicit-any */
export const handlers: any = nextAuth.handlers;
export const signIn: any = nextAuth.signIn;
export const signOut: any = nextAuth.signOut;
export const auth: any = nextAuth.auth;
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * Get the current user ID from the session, or null if not authenticated.
 */
export async function getCurrentUserId(): Promise<string | null> {
  const session = await auth();
  return session?.user?.id ?? null;
}

/**
 * Get the current user ID, throwing 401 if not authenticated.
 */
export async function requireUserId(): Promise<string> {
  const userId = await getCurrentUserId();
  if (!userId) {
    throw new Error('UNAUTHORIZED');
  }
  return userId;
}

/**
 * Spustí `fn` pro přihlášeného uživatele v transakci, ve které je řádek
 * uživatele zamčený a platnost session ověřená přímo v DB (bez minutové cache
 * z jwt callbacku). Pro routy, které vydávají trvalé přihlašovací údaje (API
 * token, kód pro `ais login`): session zneplatněná resetem hesla by si jinak
 * v doznívající minutě vydala token, který reset přežije. Zámek řadí vydání
 * a reset za sebe – reset buď proběhne dřív (kontrola neprojde), nebo až po
 * vydání (a právě vydaný token smaže).
 *
 * @throws Error('UNAUTHORIZED') bez platné session
 */
export async function withFreshUser<T>(
  fn: (tx: Prisma.TransactionClient, userId: string) => Promise<T>,
): Promise<T> {
  const session = await auth();
  const userId: string | null = session?.user?.id ?? null;
  if (!userId) throw new Error('UNAUTHORIZED');
  const authAt = typeof session?.authAt === 'number' ? (session.authAt as number) : 0;
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ passwordChangedAt: Date | null }[]>`
      SELECT "passwordChangedAt" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const row = rows[0];
    if (!row) throw new Error('UNAUTHORIZED');
    if (row.passwordChangedAt && row.passwordChangedAt.getTime() > authAt) {
      throw new Error('UNAUTHORIZED');
    }
    return fn(tx, userId);
  });
}

/** Chyba z `requireUserId` / `withFreshUser` – uživatel není (platně) přihlášen. */
export function isUnauthorizedError(err: unknown): boolean {
  return err instanceof Error && err.message === 'UNAUTHORIZED';
}
