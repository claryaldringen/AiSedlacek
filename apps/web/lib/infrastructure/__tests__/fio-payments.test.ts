import { describe, it, expect } from 'vitest';
import { isVariableSymbolOf, userBankPayments } from '../fio-payments';
import type { FioTransaction } from '../fio-statement';

function tx(
  id: string,
  amount: number,
  vs: string | null,
  extra: Partial<FioTransaction> = {},
): FioTransaction {
  return {
    id,
    amount,
    currency: 'CZK',
    variableSymbol: vs,
    date: '2026-11-20',
    orderId: null,
    ...extra,
  };
}

describe('isVariableSymbolOf', () => {
  it.each([
    ['123456', true],
    ['0123456', true],
    ['123457', false],
    ['123456abc', false],
    ['', false],
    [null, false],
    ['12345678901', false],
  ])('%s → %s', (vs, expected) => {
    expect(isVariableSymbolOf(vs, 123456)).toBe(expected);
  });
});

describe('userBankPayments', () => {
  it('vrátí jen příchozí platby s VS uživatele', () => {
    const payments = userBankPayments(
      [
        tx('1', 200, '123456'),
        tx('2', 100, '654321'),
        tx('3', -50, '123456'),
        tx('4', 100, null),
        tx('5', 40, '123456', { currency: 'EUR', date: '2026-11-21' }),
      ],
      123456,
    );
    expect(payments).toEqual([
      {
        referenceId: 'fio-1',
        referenceIds: ['fio-1'],
        netHalire: 20_000,
        currency: 'CZK',
        date: '2026-11-20',
      },
      {
        referenceId: 'fio-5',
        referenceIds: ['fio-5'],
        netHalire: 4_000,
        currency: 'EUR',
        date: '2026-11-21',
      },
    ]);
  });

  it('storno bankou (stejné ID pokynu, opačné znaménko, bez VS) platbu vynuluje', () => {
    const payments = userBankPayments(
      [tx('10', 1000, '123456', { orderId: 'P1' }), tx('11', -1000, null, { orderId: 'P1' })],
      123456,
    );
    expect(payments).toEqual([
      expect.objectContaining({ referenceId: 'fio-10', referenceIds: ['fio-10'], netHalire: 0 }),
    ]);
  });

  it('opakované zaúčtování jednoho pokynu je jedna platba pod ID prvního pohybu', () => {
    const payments = userBankPayments(
      [
        tx('21', 500, '123456', { orderId: 'P2' }),
        tx('20', 500, '123456', { orderId: 'P2' }),
        tx('22', -500, null, { orderId: 'P2' }),
      ],
      123456,
    );
    expect(payments).toEqual([
      expect.objectContaining({
        referenceId: 'fio-20',
        referenceIds: ['fio-20', 'fio-21'],
        netHalire: 50_000,
      }),
    ]);
  });

  it('dvě platby s různými pokyny jsou dvě platby', () => {
    const payments = userBankPayments(
      [tx('1', 100, '123456', { orderId: 'A' }), tx('2', 100, '123456', { orderId: 'B' })],
      123456,
    );
    expect(payments.map((p) => p.referenceId)).toEqual(['fio-1', 'fio-2']);
  });

  it('haléře sčítá přesně a smíšenou měnu pokynu nehlásí jako CZK', () => {
    const [payment] = userBankPayments(
      [
        tx('1', 0.1, '123456', { orderId: 'X' }),
        tx('2', 0.2, '123456', { orderId: 'X' }),
        tx('3', 1, null, { orderId: 'X', currency: 'EUR' }),
      ],
      123456,
    );
    expect(payment).toMatchObject({ netHalire: 130, currency: null });
  });
});
