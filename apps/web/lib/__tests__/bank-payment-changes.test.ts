import { describe, it, expect } from 'vitest';
import { countNewlyPaid } from '@/lib/bank-payment-changes';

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
