import { describe, it, expect } from 'vitest';
import { LLM_MAX_TOKENS } from '../llm-limits';

// Web volá import kontextu a metadata nestreamovaně. SDK takový požadavek odmítne
// ještě před odesláním, když by mohl běžet déle než 10 minut:
// 3600 s × max_tokens / 128 000 > 600 s, tj. nad 21 333 tokenů.
const SDK_NONSTREAMING_MAX_TOKENS = 21_333;

describe('LLM_MAX_TOKENS', () => {
  it('limity nestreamovaných volání webu se vejdou do stropu SDK', () => {
    expect(LLM_MAX_TOKENS.fetchContext).toBeLessThanOrEqual(SDK_NONSTREAMING_MAX_TOKENS);
    expect(LLM_MAX_TOKENS.contextMetadata).toBeLessThanOrEqual(SDK_NONSTREAMING_MAX_TOKENS);
  });
});
