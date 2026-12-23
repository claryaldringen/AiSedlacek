/**
 * Které OAuth poskytovatele má tahle instalace zapnuté. Jeden zdroj pro
 * registraci v NextAuth (`lib/auth.ts`) i pro přihlašovací stránku – ta smí
 * nabídnout jen tlačítko poskytovatele, který je opravdu zaregistrovaný.
 *
 * Poskytovatel bez klíčů se neregistruje vůbec: Auth.js by ho jinak přijal
 * a každý pokus o přihlášení (i dotaz robota na /api/auth/signin/github) by
 * skončil chybou `"client.client_id" must be a string` v logu.
 *
 * Soubor nesmí importovat nic serverového (Prisma, next-auth) – typ
 * `OAuthProviderId` si bere i klientská komponenta přihlášení.
 */

export const OAUTH_PROVIDER_IDS = ['google', 'github'] as const;
export type OAuthProviderId = (typeof OAUTH_PROVIDER_IDS)[number];

export interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
}

const ENV_PREFIX: Record<OAuthProviderId, string> = {
  google: 'GOOGLE',
  github: 'GITHUB',
};

type Env = Record<string, string | undefined>;

/** Klíče poskytovatele, nebo null, když chybí (nebo je prázdný) kterýkoli z nich. */
export function oauthCredentials(
  provider: OAuthProviderId,
  env: Env = process.env,
): OAuthCredentials | null {
  // Vedle našich názvů i ty, které si Auth.js doplňuje sám (AUTH_GOOGLE_ID…) –
  // instalace nastavená jen přes ně by jinak o přihlášení potichu přišla.
  // Bere se vždy celá dvojice: id z jedné a secret z druhé k sobě nepatří.
  const prefix = ENV_PREFIX[provider];
  const pairs: Array<[string, string]> = [
    [`${prefix}_CLIENT_ID`, `${prefix}_CLIENT_SECRET`],
    [`AUTH_${prefix}_ID`, `AUTH_${prefix}_SECRET`],
  ];
  for (const [idName, secretName] of pairs) {
    const clientId = env[idName]?.trim();
    const clientSecret = env[secretName]?.trim();
    if (clientId && clientSecret) return { clientId, clientSecret };
  }
  return null;
}

/** Poskytovatelé, kteří mají oba klíče – jen ti se registrují a nabízejí v UI. */
export function enabledOAuthProviders(env: Env = process.env): OAuthProviderId[] {
  return OAUTH_PROVIDER_IDS.filter((provider) => oauthCredentials(provider, env) !== null);
}

/** Poskytovatel přihlášení heslem – registruje se vždy. */
const CREDENTIALS_PROVIDER_ID = 'credentials';

/**
 * Míří cesta na přihlášení nebo callback poskytovatele, kterého tahle
 * instalace nemá? Routa na takový požadavek odpoví 404 dřív, než ho dostane
 * Auth.js – ten by každý dotaz robota (`/api/auth/signin/github`,
 * `/signin/facebook`) zapsal do logu jako chybu. Porovnává se přesně jako
 * v Auth.js (velikost písmen rozhoduje).
 */
export function isDisabledOAuthPath(pathname: string, env: Env = process.env): boolean {
  const match = /\/api\/auth\/(?:signin|callback)\/([^/]+)\/?$/.exec(pathname);
  if (!match) return false;
  const provider = match[1]!;
  if (provider === CREDENTIALS_PROVIDER_ID) return false;
  return !(enabledOAuthProviders(env) as string[]).includes(provider);
}
