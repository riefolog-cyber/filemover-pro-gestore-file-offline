/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Operazioni di sicurezza condivise da server.js, server.ts e historyStore.js:
 * backup del file che sta per essere sovrascritto, ripristino, verifica che la
 * destinazione sia scrivibile e spazio libero disponibile.
 */

import fs from 'node:fs';
import path from 'node:path';

/** Primo antenato esistente (la destinazione potrebbe non esistere ancora). */
export function findExistingAncestor(targetPath) {
  let current = path.resolve(targetPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return current;
}

/** Scrittura reale di prova: i permessi POSIX da soli non bastano su Windows. */
export async function checkDestinationWritable(destFolder) {
  const existing = findExistingAncestor(destFolder);
  if (!existing) return false;
  try {
    const stat = await fs.promises.stat(existing);
    if (!stat.isDirectory()) return false;
    await fs.promises.access(existing, fs.constants.W_OK);
    const probe = path.join(
      existing,
      `.filemover-write-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.tmp`
    );
    await fs.promises.writeFile(probe, '');
    await fs.promises.unlink(probe);
    return true;
  } catch {
    return false;
  }
}

/** Byte disponibili, oppure null se il sistema non espone statfs. */
export async function getFreeBytes(targetPath) {
  const existing = findExistingAncestor(targetPath);
  if (!existing || typeof fs.promises.statfs !== 'function') return null;
  try {
    const stats = await fs.promises.statfs(existing);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

/**
 * Percorso di backup dentro <destinazione>/.filemover-backup/<esecuzione>/...
 * La cartella è nascosta, quindi viene ignorata dalle scansioni successive.
 */
export function createBackupPath(destRoot, executionId, relativePath) {
  const safeRun =
    String(executionId || 'run').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'run';
  const parts = String(relativePath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..');
  const root = path.join(destRoot, '.filemover-backup', safeRun);
  let candidate = path.join(root, ...(parts.length ? parts : ['backup.bin']));
  if (!candidate.startsWith(root + path.sep)) {
    candidate = path.join(root, 'backup.bin');
  }
  if (!fs.existsSync(candidate)) return candidate;

  const dir = path.dirname(candidate);
  const ext = path.extname(candidate);
  const base = path.basename(candidate, ext);
  let counter = 1;
  let unique = path.join(dir, `${base} (${counter})${ext}`);
  while (fs.existsSync(unique) && counter < 10000) {
    counter++;
    unique = path.join(dir, `${base} (${counter})${ext}`);
  }
  return unique;
}

/** Sposta il file esistente nel backup (rename, con copia verificata di riserva). */
export async function moveToBackup(sourcePath, backupPath, copyVerified) {
  await fs.promises.mkdir(path.dirname(backupPath), { recursive: true });
  try {
    await fs.promises.rename(sourcePath, backupPath);
  } catch {
    await copyVerified(sourcePath, backupPath);
    await fs.promises.unlink(sourcePath);
  }
}

/** Riporta il backup nella posizione indicata. */
export async function restoreFromBackup(backupPath, targetPath, copyVerified) {
  if (!backupPath || !fs.existsSync(backupPath)) return false;
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  try {
    await fs.promises.rename(backupPath, targetPath);
  } catch {
    await copyVerified(backupPath, targetPath);
    await fs.promises.unlink(backupPath);
  }
  return true;
}
