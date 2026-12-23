import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Příkazy list, show, diff a collections delete nad mockovaným API a skutečným
// workspace v dočasném adresáři.

const api = vi.hoisted(() => ({
  get: vi.fn(),
  postJson: vi.fn(),
  patchJson: vi.fn(),
  delete: vi.fn(),
  postFormData: vi.fn(),
}));
const rl = vi.hoisted(() => ({ question: vi.fn(), close: vi.fn() }));

vi.mock('../lib/require-auth.js', () => ({
  requireAuth: () => ({ token: 'test-token', api }),
}));
vi.mock('node:readline/promises', () => ({ createInterface: () => rl }));

const { listCommand } = await import('../commands/list.js');
const { showCommand } = await import('../commands/show.js');
const { diffCommand } = await import('../commands/diff.js');
const { collectionsCommand } = await import('../commands/collections.js');
const { writePageFiles } = await import('../lib/workspace.js');

class ExitError extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

let tmpDir: string;
let logs: string[];
let errors: string[];

function setTty(value: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
}

const originalTty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ais-cli-test-'));
  vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => {
    logs.push(String(msg ?? ''));
  });
  vi.spyOn(console, 'error').mockImplementation((msg?: unknown) => {
    errors.push(String(msg ?? ''));
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new ExitError(code as number | undefined);
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  Object.defineProperty(process.stdin, 'isTTY', { value: originalTty.stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: originalTty.stdout, configurable: true });
  process.exitCode = undefined;
});

const PAGE = {
  id: 'cmabcdefgh12345',
  filename: 'scan.jpg',
  displayName: null,
  status: 'pending',
  collectionId: null,
  createdAt: '2026-10-01T10:00:00.000Z',
};

describe('ais list', () => {
  afterEach(() => {
    listCommand.setOptionValue('collection', undefined);
  });

  it('has no collection column – the API does not return the collection relation', async () => {
    api.get.mockResolvedValue([PAGE]);

    await listCommand.parseAsync([], { from: 'user' });

    expect(api.get).toHaveBeenCalledWith('/api/pages');
    const out = logs.join('\n');
    expect(out).toContain('scan.jpg');
    expect(out).not.toContain('Kolekce');
  });

  it('explains that pages inside collections need -c when nothing is listed', async () => {
    api.get.mockResolvedValue([]);

    await listCommand.parseAsync([], { from: 'user' });

    expect(logs.join('\n')).toContain('ais list -c <collectionId>');
  });

  it('URL-encodes the collection ID', async () => {
    api.get.mockResolvedValue([]);

    await listCommand.parseAsync(['-c', 'a b&status=x'], { from: 'user' });

    expect(api.get).toHaveBeenCalledWith('/api/pages?collectionId=a%20b%26status%3Dx');
  });
});

describe('ais show', () => {
  it('prints the collection ID returned by the API', async () => {
    api.get.mockResolvedValue({ ...PAGE, collectionId: 'col-123', document: null });

    await showCommand.parseAsync([PAGE.id], { from: 'user' });

    expect(logs.join('\n')).toContain('Kolekce: col-123');
  });

  it('prints no collection line for a page outside collections', async () => {
    api.get.mockResolvedValue({ ...PAGE, document: null });

    await showCommand.parseAsync([PAGE.id], { from: 'user' });

    expect(logs.join('\n')).not.toContain('Kolekce');
  });
});

describe('ais diff', () => {
  function pull(pageId: string): void {
    writePageFiles({
      pageId,
      documentId: `doc-${pageId}`,
      transcription: 'Přepis',
      translation: 'Překlad',
      context: 'Kontext',
      glossary: '',
    });
  }

  it('lists changes of healthy pages even when another page has corrupt metadata', async () => {
    pull('page1');
    pull('page2');
    fs.writeFileSync(path.join(tmpDir, '.ais-workspace', 'page1', '.meta.json'), '{ poškozeno');
    fs.writeFileSync(path.join(tmpDir, '.ais-workspace', 'page2', 'translation.md'), 'Úprava');

    await diffCommand.parseAsync([], { from: 'user' });

    const out = logs.join('\n');
    expect(out).toContain('Stránka page1: nelze vyhodnotit');
    expect(out).toContain('Stránka page2:');
    expect(out).toContain('translation.md');
    expect(out).not.toContain('Žádné lokální změny');
    expect(process.exitCode).toBe(1);
  });

  it('reports no changes with a zero exit code for a clean workspace', async () => {
    pull('page1');

    await diffCommand.parseAsync([], { from: 'user' });

    expect(logs.join('\n')).toContain('Žádné lokální změny');
    expect(process.exitCode).toBeUndefined();
  });
});

describe('ais collections delete', () => {
  const deleteCommand = collectionsCommand.commands.find((c) => c.name() === 'delete')!;

  afterEach(() => {
    deleteCommand.setOptionValue('yes', undefined);
  });

  it('refuses to delete without --yes in non-interactive mode', async () => {
    setTty(false);

    await expect(deleteCommand.parseAsync(['col-1'], { from: 'user' })).rejects.toThrow(ExitError);

    expect(api.delete).not.toHaveBeenCalled();
    expect(rl.question).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('--yes');
  });

  it('does not delete when the confirmation is declined', async () => {
    setTty(true);
    rl.question.mockResolvedValue('');

    await deleteCommand.parseAsync(['col-1'], { from: 'user' });

    expect(rl.question).toHaveBeenCalledTimes(1);
    expect(rl.close).toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('deletes after an interactive confirmation', async () => {
    setTty(true);
    rl.question.mockResolvedValue('ano');
    api.delete.mockResolvedValue({ ok: true });

    await deleteCommand.parseAsync(['col-1'], { from: 'user' });

    expect(api.delete).toHaveBeenCalledWith('/api/collections/col-1');
  });

  it('skips the confirmation with --yes', async () => {
    setTty(false);
    api.delete.mockResolvedValue({ ok: true });

    await deleteCommand.parseAsync(['col-1', '--yes'], { from: 'user' });

    expect(rl.question).not.toHaveBeenCalled();
    expect(api.delete).toHaveBeenCalledWith('/api/collections/col-1');
  });
});
