import { describe, it, expect, vi } from 'vitest';
import { enabledOAuthProviders, oauthCredentials } from '../oauth-providers';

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
});
