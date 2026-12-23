import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import en from '../../../../messages/en.json';

// Přihlašovací stránka smí nabídnout jen poskytovatele, který je zaregistrovaný
// v NextAuth (má oba klíče) – tlačítko bez klíčů vede jen na chybovou stránku.

vi.mock('next-auth/react', () => ({ signIn: vi.fn() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock('next-intl', () => ({
  useTranslations: (namespace: 'auth' | 'common') => (key: string) =>
    (en[namespace] as Record<string, string>)[key] ?? key,
}));
vi.mock('@/components/HeroCarousel', () => ({ default: () => null }));
vi.mock('@/components/LocaleSwitcher', () => ({ default: () => null }));

import LoginForm from '../LoginForm';
import LoginPage, { dynamic } from '../page';

const GOOGLE_BUTTON = en.auth.continueWithGoogle;
const LOGIN_BUTTON = en.auth.loginButton;

afterEach(() => vi.unstubAllEnvs());

describe('LoginForm – tlačítka OAuth', () => {
  it('se zapnutým Googlem nabídne tlačítko i oddělovač', () => {
    const html = renderToStaticMarkup(<LoginForm oauthProviders={['google']} />);
    expect(html).toContain(GOOGLE_BUTTON);
    expect(html).toContain(`>${en.auth.or}<`);
    expect(html).toContain(LOGIN_BUTTON);
  });

  it('bez poskytovatelů zůstane jen formulář s heslem', () => {
    const html = renderToStaticMarkup(<LoginForm oauthProviders={[]} />);
    expect(html).not.toContain(GOOGLE_BUTTON);
    expect(html).not.toContain(`>${en.auth.or}<`);
    expect(html).toContain(LOGIN_BUTTON);
  });

  it('samotný GitHub tlačítko Googlu nezapne a žádné tlačítko GitHubu stránka nemá', () => {
    const html = renderToStaticMarkup(<LoginForm oauthProviders={['github']} />);
    expect(html).not.toContain(GOOGLE_BUTTON);
    expect(html.toLowerCase()).not.toContain('github');
  });
});

describe('LoginPage – poskytovatelé podle prostředí serveru', () => {
  function stubKeys(env: Record<string, string>): void {
    for (const name of [
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
    ]) {
      vi.stubEnv(name, env[name] ?? '');
    }
  }

  it('renderuje se při každém požadavku, ne při buildu (ten klíče nemá)', () => {
    expect(dynamic).toBe('force-dynamic');
  });

  it('s klíči Googlu tlačítko nabídne', () => {
    stubKeys({ GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret' });
    expect(renderToStaticMarkup(<LoginPage />)).toContain(GOOGLE_BUTTON);
  });

  it('bez klíčů (nebo jen s jedním) tlačítko nenabídne', () => {
    stubKeys({});
    expect(renderToStaticMarkup(<LoginPage />)).not.toContain(GOOGLE_BUTTON);
    stubKeys({ GOOGLE_CLIENT_ID: 'g-id' });
    expect(renderToStaticMarkup(<LoginPage />)).not.toContain(GOOGLE_BUTTON);
  });
});
