import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  FIO_MIN_INTERVAL_MS,
  getFioTransactions,
  parseFioTransactions,
  pragueDate,
  resetFioStatementForTests,
} from '../fio-statement';

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

function statement(transactions: unknown[]): unknown {
  return {
    accountStatement: { info: { currency: 'CZK' }, transactionList: { transaction: transactions } },
  };
}

function fioTx(
  id: number,
  amount: number,
  vs: string | null,
  extra: { currency?: string; date?: unknown; orderId?: number } = {},
): unknown {
  return {
    column22: { value: id, name: 'ID pohybu', id: 22 },
    column0: { value: extra.date ?? '2026-11-20+0100', name: 'Datum', id: 0 },
    column1: { value: amount, name: 'Objem', id: 1 },
    column14: { value: extra.currency ?? 'CZK', name: 'Měna', id: 14 },
    column5: vs === null ? null : { value: vs, name: 'VS', id: 5 },
    column17:
      extra.orderId === undefined ? null : { value: extra.orderId, name: 'ID pokynu', id: 17 },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let now = T0;
const clock = (): number => now;

beforeEach(() => {
  resetFioStatementForTests();
  now = T0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pragueDate', () => {
  it('počítá den v pražském čase (zimní i letní čas)', () => {
    expect(pragueDate(Date.UTC(2026, 10, 30, 22, 59))).toBe('2026-11-30');
    expect(pragueDate(Date.UTC(2026, 10, 30, 23, 30))).toBe('2026-12-01');
    expect(pragueDate(Date.UTC(2026, 6, 15, 22, 30))).toBe('2026-07-16');
  });
});

describe('getFioTransactions', () => {
  it('ptá se na fioapi.fio.cz za posledních 85 dní pražského času, bez přesměrování', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(jsonResponse(statement([fioTx(1, 100, '123456', { orderId: 9 })])));

    const result = await getFioTransactions('tok/en', { fetchImpl, now: clock });

    expect(result).toEqual({
      ok: true,
      transactions: [
        {
          id: '1',
          amount: 100,
          currency: 'CZK',
          variableSymbol: '123456',
          date: '2026-11-20',
          orderId: '9',
        },
      ],
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(
      'https://fioapi.fio.cz/v1/rest/periods/tok%2Fen/2026-09-07/2026-12-01/transactions.json',
    );
    expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('po pražské půlnoci (v UTC ještě včera) už žádá nový den', async () => {
    now = Date.UTC(2026, 10, 30, 23, 30); // 1. 12. 0:30 v Praze
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(statement([])));

    await getFioTransactions('t', { fetchImpl, now: clock });

    expect(fetchImpl.mock.calls[0]![0]).toContain('/2026-09-07/2026-12-01/transactions.json');
  });

  it('do intervalu tokenu vrací výpis z paměti – limit Fio platí pro token, ne pro uživatele', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(statement([fioTx(1, 100, '1')])));

    await getFioTransactions('t', { fetchImpl, now: clock });
    now = T0 + FIO_MIN_INTERVAL_MS - 1;
    const second = await getFioTransactions('t', { fetchImpl, now: clock });

    expect(second.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now = T0 + FIO_MIN_INTERVAL_MS;
    await getFioTransactions('t', { fetchImpl, now: clock });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('interval má rezervu nad 30 s limitem Fio', () => {
    expect(FIO_MIN_INTERVAL_MS).toBeGreaterThan(30_000);
  });

  it('souběžná ověření sdílejí jeden dotaz', async () => {
    let resolve!: (r: Response) => void;
    const fetchImpl = vi.fn().mockReturnValue(new Promise<Response>((r) => (resolve = r)));

    const a = getFioTransactions('t', { fetchImpl, now: clock });
    const b = getFioTransactions('t', { fetchImpl, now: clock });
    resolve(jsonResponse(statement([])));

    expect(await a).toEqual({ ok: true, transactions: [] });
    expect(await b).toEqual({ ok: true, transactions: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('409 od Fio vrátí rate_limited a celý interval se banky neptá', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('', { status: 409 }));

    expect(await getFioTransactions('t', { fetchImpl, now: clock })).toEqual({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 32,
    });

    now = T0 + 10_000;
    expect(await getFioTransactions('t', { fetchImpl, now: clock })).toEqual({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 22,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('422 (okno za 90 dní) zaloguje s vysvětlením', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('', { status: 422 }));

    expect(await getFioTransactions('t', { fetchImpl, now: clock })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('90 dní'));
  });

  it.each([
    ['síťová chyba / timeout', () => Promise.reject(new DOMException('timeout', 'TimeoutError'))],
    ['HTTP 500 (neplatný token)', () => Promise.resolve(new Response('', { status: 500 }))],
    ['nevalidní JSON', () => Promise.resolve(new Response('<html>', { status: 200 }))],
  ])('%s → unavailable, token se do konce intervalu znovu nepoužije', async (_label, respond) => {
    const fetchImpl = vi.fn().mockImplementation(respond);

    expect(await getFioTransactions('secret-token', { fetchImpl, now: clock })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    now = T0 + 5_000;
    expect(await getFioTransactions('secret-token', { fetchImpl, now: clock })).toMatchObject({
      reason: 'rate_limited',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Token je součástí URL – nesmí se dostat do logu.
    const logged = [
      ...vi.mocked(console.error).mock.calls,
      ...vi.mocked(console.warn).mock.calls,
    ].flat();
    expect(logged.join(' ')).not.toContain('secret-token');
  });
});

describe('parseFioTransactions', () => {
  it('vezme ID pohybu, objem, měnu, VS, datum a ID pokynu; neúplné pohyby přeskočí', () => {
    const parsed = parseFioTransactions(
      statement([
        fioTx(1, 250.5, ' 0012345 ', { currency: 'CZK ', date: '2026-07-27+02:00', orderId: 77 }),
        fioTx(2, -20, null, { date: Date.UTC(2026, 10, 30, 23, 0) }),
        { column22: { value: 3 } },
        null,
        { column1: { value: 10 } },
        { column22: { value: 4 }, column1: { value: Number.NaN } },
      ]),
    );
    expect(parsed).toEqual([
      {
        id: '1',
        amount: 250.5,
        currency: 'CZK',
        variableSymbol: '0012345',
        date: '2026-07-27',
        orderId: '77',
      },
      {
        id: '2',
        amount: -20,
        currency: 'CZK',
        variableSymbol: null,
        date: '2026-12-01',
        orderId: null,
      },
    ]);
  });

  it.each([null, {}, { accountStatement: {} }, { accountStatement: { transactionList: null } }])(
    'bez seznamu pohybů vrátí prázdné pole (%j)',
    (data) => {
      expect(parseFioTransactions(data)).toEqual([]);
    },
  );
});
