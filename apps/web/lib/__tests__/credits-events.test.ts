import { describe, it, expect, afterEach, vi } from 'vitest';
import { CREDITS_CHANGED_EVENT, notifyCreditsChanged, onCreditsChanged } from '../credits-events';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('credits-events', () => {
  it('bez window (server) nic nedělá a nespadne', () => {
    expect(() => notifyCreditsChanged()).not.toThrow();
    expect(() => onCreditsChanged(() => {})()).not.toThrow();
  });

  it('oznámení zavolá přihlášený posluchač, po odhlášení už ne', () => {
    vi.stubGlobal('window', new EventTarget());
    const listener = vi.fn();
    const unsubscribe = onCreditsChanged(listener);

    notifyCreditsChanged();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    notifyCreditsChanged();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(CREDITS_CHANGED_EVENT).toBe('credits-changed');
  });
});
