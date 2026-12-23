import { describe, it, expect } from 'vitest';
import { cardReturnState, countNewlyPaid } from '@/lib/bank-payment-changes';

describe('countNewlyPaid', () => {
  it('počítá platby, které přešly z čekající (i prošlé a zrušené) na zaplacenou', () => {
    const before = [
      { id: 'a', status: 'pending' },
      { id: 'b', status: 'expired' },
      { id: 'c', status: 'cancelled' },
      { id: 'd', status: 'pending' },
    ];
    const after = [
      { id: 'a', status: 'paid' },
      { id: 'b', status: 'paid' },
      { id: 'c', status: 'paid' },
      { id: 'd', status: 'pending' },
    ];
    expect(countNewlyPaid(before, after)).toBe(3);
  });

  it('už dříve zaplacené ani dosud neznámé platby nepočítá', () => {
    const before = [{ id: 'a', status: 'paid' }];
    const after = [
      { id: 'a', status: 'paid' },
      { id: 'nova', status: 'paid' },
    ];
    expect(countNewlyPaid(before, after)).toBe(0);
    expect(countNewlyPaid([], after)).toBe(0);
  });
});

describe('cardReturnState – návrat z platby kartou', () => {
  const payments = [
    { id: 'p1', status: 'pending' },
    { id: 'p2', status: 'paid' },
    { id: 'p3', status: 'cancelled' },
    { id: 'p4', status: 'manual' },
  ];

  it('návrat před potvrzením brány: „zpracovává se“, nikdy „zaplaceno“', () => {
    expect(cardReturnState(payments, 'p1')).toBe('processing');
  });

  it('zaplaceno až podle stavu ze serveru', () => {
    expect(cardReturnState(payments, 'p2')).toBe('paid');
  });

  it('neznámé (cizí) id, zrušená nebo ručně řešená platba ani chybějící parametr nic neukážou', () => {
    expect(cardReturnState(payments, 'cizi')).toBeNull();
    expect(cardReturnState(payments, 'p3')).toBeNull();
    expect(cardReturnState(payments, 'p4')).toBeNull();
    expect(cardReturnState(payments, null)).toBeNull();
    expect(cardReturnState([], 'p1')).toBeNull();
  });
});
