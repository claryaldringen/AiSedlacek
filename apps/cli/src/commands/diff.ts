import { Command } from 'commander';
import chalk from 'chalk';
import { listWorkspacePages, getChangedFiles } from '../lib/workspace.js';
import * as output from '../lib/output.js';

export const diffCommand = new Command('diff')
  .description('Zobrazit lokální změny od posledního pull/push (server se nekontaktuje)')
  .argument('[pageIds...]', 'ID stránek (výchozí: všechny)')
  .action(async (pageIds: string[]) => {
    const ids = pageIds.length > 0 ? pageIds : listWorkspacePages();

    if (ids.length === 0) {
      output.info('Žádné stránky ve workspace.');
      return;
    }

    let totalChanged = 0;
    let skipped = 0;

    for (const pageId of ids) {
      let changed;
      try {
        changed = getChangedFiles(pageId);
      } catch (e: unknown) {
        // Jedna poškozená stránka (nečitelná .meta.json, neplatné ID) nesmí shodit
        // výpis ostatních.
        output.warn(`\nStránka ${pageId}: nelze vyhodnotit – ${(e as Error).message}`);
        output.info(
          '  Metadata jsou zřejmě poškozená; obnovíte je přes `ais pull <pageId> --force`.',
        );
        skipped++;
        continue;
      }
      if (changed.length === 0) continue;

      console.log(chalk.bold(`\nStránka ${pageId}:`));
      for (const c of changed) {
        console.log(`  ${chalk.yellow('M')} ${c.file}`);
      }
      totalChanged += changed.length;
    }

    if (totalChanged === 0 && skipped === 0) {
      output.info('Žádné lokální změny.');
    } else if (totalChanged > 0) {
      output.info(`\nCelkem: ${totalChanged} změněných souborů.`);
    }
    // Neúplný výsledek nesmí vypadat jako „beze změn“ (skripty/agenti).
    if (skipped > 0) {
      output.warn(`Přeskočeno stránek s poškozenými metadaty: ${skipped}.`);
      process.exitCode = 1;
    }
  });
