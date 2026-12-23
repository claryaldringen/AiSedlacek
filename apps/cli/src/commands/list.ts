import { Command } from 'commander';
import { requireAuth } from '../lib/require-auth.js';
import * as output from '../lib/output.js';

export const listCommand = new Command('list')
  .description('Zobrazit seznam stránek kolekce, bez -c stránek mimo kolekce')
  .option(
    '-c, --collection <id>',
    'ID kolekce (viz `ais collections`); bez něj se vypíšou jen stránky nezařazené do žádné kolekce',
  )
  .option('--json', 'Vypsat surová data jako JSON (plná ID — vhodné pro agenty/skripty)')
  .action(async (options) => {
    const { api } = requireAuth();

    try {
      let url = '/api/pages';
      if (options.collection) url += `?collectionId=${encodeURIComponent(options.collection)}`;
      const data = await api.get(url);
      const pages = data.pages ?? data;

      if (options.json) {
        console.log(JSON.stringify(pages, null, 2));
        return;
      }

      if (pages.length === 0) {
        output.info(
          options.collection
            ? 'Kolekce neobsahuje žádné stránky.'
            : 'Žádné stránky mimo kolekce. Stránky kolekce vypíše `ais list -c <collectionId>`.',
        );
        return;
      }

      output.table(
        // Sloupec s kolekcí tu není: výpis je vždy jen z jedné kolekce (-c), nebo jen
        // ze stránek mimo kolekce – API název kolekce nevrací.
        ['ID', 'Soubor', 'Status', 'Vytvořeno'],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        pages.map((p: any) => [
          p.id.slice(0, 8),
          p.displayName ?? p.filename,
          output.statusBadge(p.status),
          new Date(p.createdAt).toLocaleDateString('cs'),
        ]),
      );
    } catch (e: unknown) {
      output.error((e as Error).message);
      process.exit(1);
    }
  });
