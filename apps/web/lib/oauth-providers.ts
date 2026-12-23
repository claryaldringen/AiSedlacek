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
  const clientId = env[`${ENV_PREFIX[provider]}_CLIENT_ID`]?.trim();
  const clientSecret = env[`${ENV_PREFIX[provider]}_CLIENT_SECRET`]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** Poskytovatelé, kteří mají oba klíče – jen ti se registrují a nabízejí v UI. */
export function enabledOAuthProviders(env: Env = process.env): OAuthProviderId[] {
  return OAUTH_PROVIDER_IDS.filter((provider) => oauthCredentials(provider, env) !== null);
}
