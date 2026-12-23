import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Příkaz `ais login`: autorizační adresa se musí vypsat vždy – na stroji bez
// prohlížeče (SSH, kontejner) by se jinak nešlo přihlásit.

const auth = vi.hoisted(() => ({ getToken: vi.fn(), saveToken: vi.fn() }));
const openMock = vi.hoisted(() => vi.fn());
const exchangeCode = vi.hoisted(() => vi.fn());

vi.mock('../lib/auth.js', () => auth);
vi.mock('../lib/config.js', () => ({ loadConfig: () => ({ server: 'https://ais.test' }) }));
vi.mock('open', () => ({ default: openMock }));
vi.mock('ora', () => ({
  default: () => {
    const spinner = { text: '', start: () => spinner, stop: () => spinner };
    return spinner;
  },
}));
vi.mock('../lib/login-flow.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/login-flow.js')>()),
  exchangeCode,
}));

const { loginCommand, loginInstructions } = await import('../commands/login.js');

let logs: string[];

beforeEach(() => {
  vi.clearAllMocks();
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => {
    logs.push(String(msg ?? ''));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  auth.getToken.mockReturnValue(null);
  exchangeCode.mockResolvedValue('new-token');
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Počká na vypsanou autorizační adresu a dokončí přihlášení voláním callbacku. */
async function completeLoginFromPrintedUrl(): Promise<URL> {
  const printed = await vi.waitFor(() => {
    const match = logs.join('\n').match(/https:\/\/ais\.test\/auth\/cli\?\S+/);
    if (!match) throw new Error('autorizační adresa zatím nebyla vypsána');
    return match[0];
  });
  const authUrl = new URL(printed);
  const callback = new URL(authUrl.searchParams.get('redirect')!);
  callback.searchParams.set('state', authUrl.searchParams.get('state')!);
  callback.searchParams.set('code', 'one-time-code');
  const res = await fetch(callback);
  expect(res.status).toBe(200);
  return authUrl;
}

describe('ais login', () => {
  it('includes the URL in the instructions', () => {
    expect(loginInstructions('https://ais.test/auth/cli?state=x')).toContain(
      'https://ais.test/auth/cli?state=x',
    );
  });

  it('prints the authorization URL and logs in even when no browser can be opened', async () => {
    openMock.mockRejectedValue(new Error('spawn xdg-open ENOENT'));

    const done = loginCommand.parseAsync([], { from: 'user' });
    const authUrl = await completeLoginFromPrintedUrl();
    await done;

    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(exchangeCode).toHaveBeenCalledWith(
      'https://ais.test',
      'one-time-code',
      expect.any(String),
    );
    expect(auth.saveToken).toHaveBeenCalledWith('new-token');
  });

  it('prints the same URL it opens in the browser', async () => {
    openMock.mockResolvedValue({ on: vi.fn() });

    const done = loginCommand.parseAsync([], { from: 'user' });
    const authUrl = await completeLoginFromPrintedUrl();
    await done;

    expect(openMock).toHaveBeenCalledWith(authUrl.toString());
    expect(auth.saveToken).toHaveBeenCalledWith('new-token');
  });
});
