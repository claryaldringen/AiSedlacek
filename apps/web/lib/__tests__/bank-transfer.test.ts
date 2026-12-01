import { describe, it, expect } from 'vitest';
import { BANK_ACCOUNT, MAX_QR_AMOUNT_CZK, buildSpayd } from '../bank-transfer';

describe('BANK_ACCOUNT', () => {
  it('IBAN odpovídá zobrazenému číslu účtu a má platný kontrolní součet', () => {
    const [account, bank] = BANK_ACCOUNT.number.split('/');
    const [prefix, base] = account!.includes('-') ? account!.split('-') : ['', account!];
    const bban = bank!.padStart(4, '0') + prefix!.padStart(6, '0') + base!.padStart(10, '0');
    expect(BANK_ACCOUNT.iban.slice(4)).toBe(bban);
    expect(BANK_ACCOUNT.iban.slice(0, 2)).toBe('CZ');

    // ISO 13616: přesunout první 4 znaky na konec, písmena → čísla (A=10…), mod 97 = 1
    const rearranged = BANK_ACCOUNT.iban.slice(4) + BANK_ACCOUNT.iban.slice(0, 4);
    const numeric = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
    expect(BigInt(numeric) % 97n).toBe(1n);
  });
});

describe('buildSpayd', () => {
  it('skládá QR Platbu v korunách s variabilním symbolem a zprávou', () => {
    expect(buildSpayd({ amountCzk: 500, variableSymbol: 123456, message: 'Dobití tokenů' })).toBe(
      'SPD*1.0*ACC:CZ3920100000002803462929+FIOBCZPP*AM:500.00*CC:CZK*X-VS:123456*MSG:Dobití tokenů',
    );
  });

  it.each([0, -100, 10.5, Number.NaN, MAX_QR_AMOUNT_CZK + 1])('odmítne částku %s', (amountCzk) => {
    expect(buildSpayd({ amountCzk, variableSymbol: 123456, message: 'x' })).toBeNull();
  });

  it.each([0, -1, 1.5, 12_345_678_901])('odmítne variabilní symbol %s', (variableSymbol) => {
    expect(buildSpayd({ amountCzk: 100, variableSymbol, message: 'x' })).toBeNull();
  });

  it('přijme nejvyšší částku', () => {
    expect(buildSpayd({ amountCzk: MAX_QR_AMOUNT_CZK, variableSymbol: 1, message: '' })).toContain(
      `*AM:${MAX_QR_AMOUNT_CZK}.00*`,
    );
  });

  it('ze zprávy odstraní oddělovač * a zkrátí ji na 60 znaků', () => {
    const spayd = buildSpayd({
      amountCzk: 100,
      variableSymbol: 1,
      message: `a*b ${'č'.repeat(100)}`,
    })!;
    const msg = spayd.split('*MSG:')[1]!;
    expect(msg).not.toContain('*');
    expect(Array.from(msg)).toHaveLength(60);
    expect(msg.startsWith('ab č')).toBe(true);
  });

  it('bez zprávy pole MSG vynechá', () => {
    const spayd = buildSpayd({ amountCzk: 100, variableSymbol: 1, message: ' * ' })!;
    expect(spayd).not.toContain('MSG:');
    expect(spayd.endsWith('*X-VS:1')).toBe(true);
  });
});
