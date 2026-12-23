import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfigDir } from './config.js';

function getAuthPath(): string {
  return path.join(getConfigDir(), 'auth.json');
}

export function getToken(): string | null {
  const authPath = getAuthPath();
  if (!fs.existsSync(authPath)) return null;
  try {
    const raw = fs.readFileSync(authPath, 'utf-8');
    const data = JSON.parse(raw);
    return data.token ?? null;
  } catch {
    return null;
  }
}

export function saveToken(token: string): void {
  const dir = getConfigDir();
  // Adresář jen pro vlastníka (0o700), soubor s tokenem jen pro čtení/zápis vlastníkem (0o600).
  // `mode` u mkdir/writeFile platí jen při vytvoření – existující adresář nebo soubor
  // (např. ze starší verze CLI, po obnově ze zálohy) by si nechal širší práva, proto
  // je po zápisu nastavujeme výslovně.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const authPath = getAuthPath();
  fs.writeFileSync(authPath, JSON.stringify({ token }, null, 2), {
    mode: 0o600,
  });
  fs.chmodSync(authPath, 0o600);
  fs.chmodSync(dir, 0o700);
}

export function deleteToken(): void {
  const authPath = getAuthPath();
  if (fs.existsSync(authPath)) {
    fs.unlinkSync(authPath);
  }
}
