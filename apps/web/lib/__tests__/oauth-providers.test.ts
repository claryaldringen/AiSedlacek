import { describe, it, expect, vi } from 'vitest';
import { enabledOAuthProviders, isDisabledOAuthPath, oauthCredentials } from '../oauth-providers';

const GOOGLE = { GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret' };
const GITHUB = { GITHUB_CLIENT_ID: 'gh-id', GITHUB_CLIENT_SECRET: 'gh-secret' };

describe('oauthCredentials / enabledOAuthProviders', () => {
  it('poskytovatel je zapnutý jen s oběma klíči', () => {
    expect(enabledOAuthProviders({})).toEqual([]);
    expect(enabledOAuthProviders(GOOGLE)).toEqual(['google']);
    expect(enabledOAuthProviders(GITHUB)).toEqual(['github']);
    expect(enabledOAuthProviders({ ...GOOGLE, ...GITHUB })).toEqual(['google', 'github']);
  });

  it.each([
    ['chybí secret', { GITHUB_CLIENT_ID: 'gh-id' }],
    ['chybí id', { GITHUB_CLIENT_SECRET: 'gh-secret' }],
    ['prázdné id', { GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: 'gh-secret' }],
    ['secret jen z mezer', { GITHUB_CLIENT_ID: 'gh-id', GITHUB_CLIENT_SECRET: '  ' }],
  ])('neúplné klíče poskytovatele nezapnou (%s)', (_name, env) => {
    expect(oauthCredentials('github', env)).toBeNull();
    expect(enabledOAuthProviders({ ...GOOGLE, ...env })).toEqual(['google']);
  });

  it('vrací klíče bez okolních mezer', () => {
    expect(
      oauthCredentials('google', {
        GOOGLE_CLIENT_ID: ' g-id ',
        GOOGLE_CLIENT_SECRET: 'g-secret\n',
      }),
    ).toEqual({ clientId: 'g-id', clientSecret: 'g-secret' });
  });

  it('bez argumentu čte process.env', () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'g-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g-secret');
    vi.stubEnv('GITHUB_CLIENT_ID', '');
    vi.stubEnv('GITHUB_CLIENT_SECRET', '');
    expect(enabledOAuthProviders()).toEqual(['google']);
    vi.unstubAllEnvs();
  });

  it('bere i názvy, které si Auth.js doplňuje sám', () => {
    expect(
      oauthCredentials('google', { AUTH_GOOGLE_ID: 'a-id', AUTH_GOOGLE_SECRET: 'a-s' }),
    ).toEqual({
      clientId: 'a-id',
      clientSecret: 'a-s',
    });
    expect(
      oauthCredentials('google', { ...GOOGLE, AUTH_GOOGLE_ID: 'a-id', AUTH_GOOGLE_SECRET: 'a-s' }),
    ).toEqual({ clientId: 'g-id', clientSecret: 'g-secret' });
    expect(oauthCredentials('github', { AUTH_GITHUB_ID: 'a-id' })).toBeNull();
    // Neúplná dvojice se s druhou nemíchá.
    expect(
      oauthCredentials('google', {
        GOOGLE_CLIENT_ID: 'stare-id',
        AUTH_GOOGLE_ID: 'a-id',
        AUTH_GOOGLE_SECRET: 'a-s',
      }),
    ).toEqual({ clientId: 'a-id', clientSecret: 'a-s' });
    expect(
      oauthCredentials('google', { GOOGLE_CLIENT_ID: 'g-id', AUTH_GOOGLE_SECRET: 'a-s' }),
    ).toBeNull();
  });
});

describe('isDisabledOAuthPath', () => {
  it.each([
    '/api/auth/signin/github',
    '/api/auth/callback/github',
    '/api/auth/signin/GitHub/',
    '/api/auth/signin/Google',
    '/api/auth/signin/neznamy',
    '/api/auth/callback/facebook',
  ])('poskytovatel, kterého instalace nemá: %s', (path) => {
    expect(isDisabledOAuthPath(path, GOOGLE)).toBe(true);
  });

  it.each([
    '/api/auth/signin/google',
    '/api/auth/callback/google',
    '/api/auth/callback/credentials',
    '/api/auth/signin',
    '/api/auth/session',
    '/api/auth/providers',
    '/api/auth/csrf',
  ])('ostatní cesty jdou do Auth.js: %s', (path) => {
    expect(isDisabledOAuthPath(path, GOOGLE)).toBe(false);
  });

  it('zapnutý GitHub se neblokuje', () => {
    expect(isDisabledOAuthPath('/api/auth/callback/github', GITHUB)).toBe(false);
  });
});
