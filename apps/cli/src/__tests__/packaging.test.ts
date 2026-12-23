import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// CLI se vydává samostatně na npm. Kód z workspace (@ai-sedlacek/shared –
// detekce formátu obrázku) do něj přibalí tsup, ale jen když balíček NENÍ
// v dependencies/peerDependencies: ty tsup nechává jako externí import
// a `npm install ai-sedlacek-cli` by pak hledal balíček, který na npm není.
describe('publikovaný balíček', () => {
  const pkg = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as Record<string, Record<string, string> | undefined>;

  it.each(['dependencies', 'peerDependencies', 'optionalDependencies'])(
    '%s neobsahují workspace balíček',
    (field) => {
      const workspace = Object.keys(pkg[field] ?? {}).filter((n) => n.startsWith('@ai-sedlacek/'));
      expect(workspace).toEqual([]);
    },
  );

  it('sdílený kód je vývojová závislost (přibalí se při buildu)', () => {
    expect(pkg['devDependencies']).toHaveProperty('@ai-sedlacek/shared');
  });
});
