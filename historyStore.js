/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Registro persistente delle esecuzioni e annullamento dell'ultima operazione.
 * Usato da server.js e server.ts: il file JSON vive nella home dell'utente
 * (o in FILEMOVER_HISTORY_FILE) e resta disponibile dopo il riavvio.
 *
 * Per ogni esecuzione vengono salvati solo i file scritti davvero, con
 * dimensione e mtime di destinazione: l'annullamento di una copia elimina il
 * file solo se non è stato modificato dopo l'operazione. Se un file esistente
 * era stato sovrascritto, il backup viene ripristinato.
 */

import fs from 'node:fs';
import path from 'node:path';
import { restoreFromBackup } from './fileSafety.js';

const VERSION = 1;
// Il client esegue una richiesta per file: senza batching il registro (che
// ricresce a ogni esecuzione) verrebbe riscritto migliaia di volte, con un
// costo quadratico. La scrittura sincrona resta garantita al primo file di
// un'esecuzione, all'annullamento e allo spegnimento del server.
const PERSIST_DEBOUNCE_MS = 200;
const BACKUP_DIR_NAME = '.filemover-backup';

function isValidEntry(entry) {
  return (
    entry &&
    typeof entry === 'object' &&
    typeof entry.id === 'string' &&
    Array.isArray(entry.items) &&
    (entry.operation === 'move' || entry.operation === 'copy')
  );
}

function freeRestorePath(sourcePath) {
  if (!fs.existsSync(sourcePath)) return sourcePath;
  const dir = path.dirname(sourcePath);
  const ext = path.extname(sourcePath);
  const base = path.basename(sourcePath, ext);
  let counter = 1;
  let candidate = path.join(dir, `${base} (ripristinato ${counter})${ext}`);
  while (fs.existsSync(candidate) && counter < 10000) {
    counter++;
    candidate = path.join(dir, `${base} (ripristinato ${counter})${ext}`);
  }
  return candidate;
}

/**
 * Dopo un ripristino le cartelle di backup restano vuote: le si rimuove, ma
 * solo dentro .filemover-backup (mai un percorso arbitrario) e solo se vuote.
 */
function removeEmptyBackupDirs(backupPath) {
  if (typeof backupPath !== 'string' || !backupPath) return;
  const hasBackupSegment = (dir) => dir.split(path.sep).includes(BACKUP_DIR_NAME);
  let dir = path.dirname(backupPath);
  if (!hasBackupSegment(backupPath)) return;
  while (hasBackupSegment(dir) && path.basename(dir) !== BACKUP_DIR_NAME) {
    try {
      if (fs.readdirSync(dir).length > 0) return;
      fs.rmdirSync(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

export function createHistoryStore({ filePath, maxExecutions = 20, copyVerified }) {
  let executions = load();
  let pendingPersist = null;

  function load() {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(raw);
      if (data && Array.isArray(data.executions)) {
        return data.executions.filter(isValidEntry);
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('[FileMover Pro] Registro operazioni illeggibile:', err.message);
      }
    }
    return [];
  }

  function persist() {
    if (pendingPersist) {
      clearTimeout(pendingPersist);
      pendingPersist = null;
    }
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.tmp-${process.pid}`;
      fs.writeFileSync(
        tmpPath,
        JSON.stringify({ version: VERSION, executions }),
        'utf8'
      );
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      console.error('[FileMover Pro] Impossibile salvare il registro operazioni:', err.message);
    }
  }

  /** Scrittura differita: più file della stessa esecuzione = una sola scrittura. */
  function schedulePersist() {
    if (pendingPersist) return;
    pendingPersist = setTimeout(() => {
      pendingPersist = null;
      persist();
    }, PERSIST_DEBOUNCE_MS);
    if (typeof pendingPersist.unref === 'function') pendingPersist.unref();
  }

  /** Forza la scrittura su disco (spegnimento del server, test, annullamento). */
  function flush() {
    persist();
  }

  /** Aggiunge i file riusciti di una richiesta alla voce dell'esecuzione. */
  function record({ executionId, operation, destFolder, items }) {
    if (typeof executionId !== 'string' || !executionId || !Array.isArray(items) || items.length === 0) {
      return;
    }
    const existingEntry = executions.find((e) => e.id === executionId);
    let entry = existingEntry;
    if (!entry) {
      entry = {
        id: executionId,
        createdAt: new Date().toISOString(),
        operation: operation === 'copy' ? 'copy' : 'move',
        destFolder: String(destFolder || ''),
        items: [],
        undone: false,
      };
      executions.unshift(entry);
    }
    entry.operation = operation === 'copy' ? 'copy' : 'move';
    entry.destFolder = String(destFolder || '');

    const seen = new Set(entry.items.map((i) => `${i.sourcePath}\n${i.destPath}`));
    for (const item of items) {
      if (!item || typeof item.sourcePath !== 'string' || typeof item.destPath !== 'string') continue;
      const key = `${item.sourcePath}\n${item.destPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entry.items.push({
        sourcePath: item.sourcePath,
        destPath: item.destPath,
        size: typeof item.size === 'number' ? item.size : null,
        mtimeMs: typeof item.mtimeMs === 'number' ? item.mtimeMs : null,
        backupPath: typeof item.backupPath === 'string' ? item.backupPath : null,
      });
    }

    while (executions.length > maxExecutions) executions.pop();
    // La prima richiesta di un'esecuzione viene salvata subito: il registro
    // esiste anche se il server viene chiuso durante l'operazione.
    if (existingEntry) schedulePersist();
    else persist();
  }

  /** Elenco compatto (senza percorsi dei singoli file), più recente per primo. */
  function list(limit = 10) {
    const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
    return executions.slice(0, safeLimit).map((entry) => ({
      id: entry.id,
      createdAt: entry.createdAt,
      operation: entry.operation,
      destFolder: entry.destFolder,
      fileCount: entry.items.length,
      undone: !!entry.undone,
      undoneAt: entry.undoneAt || null,
    }));
  }

  /**
   * Annulla l'esecuzione più recente. È idempotente: un secondo tentativo dopo
   * un errore parziale salta ciò che è già stato ripristinato.
   */
  async function undoLatest(executionId) {
    const entry = executions[0];
    if (!entry) {
      return { error: 'Nessuna operazione registrata', status: 404 };
    }
    if (entry.undone) {
      return { error: "L'ultima operazione è già stata annullata", status: 409 };
    }
    if (executionId && executionId !== entry.id) {
      return { error: "È possibile annullare solo l'ultima operazione registrata", status: 409 };
    }
    if (entry.items.length === 0) {
      return { error: "L'ultima operazione non contiene file modificati", status: 409 };
    }

    const results = [];
    let restoredCount = 0;
    let removedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;

    for (const item of [...entry.items].reverse()) {
      const backupPath =
        typeof item.backupPath === 'string' && fs.existsSync(item.backupPath)
          ? item.backupPath
          : null;
      try {
        if (entry.operation === 'move') {
          let status = 'skipped';
          let message = '';

          if (fs.existsSync(item.destPath)) {
            const target = freeRestorePath(item.sourcePath);
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            try {
              await fs.promises.rename(item.destPath, target);
            } catch {
              // Dischi diversi: copia verificata e solo dopo la rimozione.
              await copyVerified(item.destPath, target);
              await fs.promises.unlink(item.destPath);
            }
            restoredCount++;
            status = 'restored';
            message =
              target === item.sourcePath
                ? 'Ripristinato nella posizione originale'
                : `Ripristinato come ${path.basename(target)} (nome già occupato)`;
          } else if (fs.existsSync(item.sourcePath)) {
            skippedCount++;
            message = 'File già presente nella cartella di origine';
          } else if (!backupPath) {
            throw new Error('File non trovato né in origine né in destinazione');
          }

          if (backupPath) {
            const target = fs.existsSync(item.destPath)
              ? freeRestorePath(item.destPath)
              : item.destPath;
            await restoreFromBackup(backupPath, target, copyVerified);
            restoredCount++;
            status = 'restored';
            message += `${message ? '; ' : ''}file precedente ripristinato${
              target === item.destPath ? '' : ` come ${path.basename(target)}`
            }`;
          }

          results.push({
            sourcePath: item.sourcePath,
            destPath: item.destPath,
            status,
            message,
          });
        } else {
          if (!fs.existsSync(item.destPath)) {
            skippedCount++;
            let message = 'Copia già assente: nulla da eliminare';
            let status = 'skipped';
            if (backupPath) {
              await restoreFromBackup(backupPath, item.destPath, copyVerified);
              restoredCount++;
              status = 'restored';
              message += '; file precedente ripristinato';
            }
            results.push({
              sourcePath: item.sourcePath,
              destPath: item.destPath,
              status,
              message,
            });
            continue;
          }

          const stat = await fs.promises.stat(item.destPath);
          if (!stat.isFile()) {
            throw new Error('La destinazione non è un file');
          }
          const unchanged =
            typeof item.size === 'number' &&
            stat.size === item.size &&
            (typeof item.mtimeMs !== 'number' || Math.abs(stat.mtimeMs - item.mtimeMs) <= 2000);
          if (!unchanged) {
            skippedCount++;
            results.push({
              sourcePath: item.sourcePath,
              destPath: item.destPath,
              status: 'skipped',
              message: `File modificato dopo la copia: non eliminato${
                backupPath ? `; file precedente conservato in ${backupPath}` : ''
              }`,
            });
            continue;
          }

          await fs.promises.unlink(item.destPath);
          removedCount++;
          let message = 'Copia eliminata';
          if (backupPath) {
            await restoreFromBackup(backupPath, item.destPath, copyVerified);
            restoredCount++;
            message += '; file precedente ripristinato';
          }
          results.push({
            sourcePath: item.sourcePath,
            destPath: item.destPath,
            status: 'removed',
            message,
          });
        }
      } catch (err) {
        errorCount++;
        results.push({
          sourcePath: item.sourcePath,
          destPath: item.destPath,
          status: 'error',
          message: err.message,
        });
      }
    }

    // Le cartelle di backup svuotate dal ripristino non devono restare per sempre.
    for (const item of entry.items) {
      if (item && item.backupPath) removeEmptyBackupDirs(item.backupPath);
    }

    // Se qualcosa non è stato ripristinato la voce resta annullabile per riprovare.
    if (errorCount === 0) {
      entry.undone = true;
      entry.undoneAt = new Date().toISOString();
    }
    persist();

    return {
      executionId: entry.id,
      restoredCount,
      removedCount,
      skippedCount,
      errorCount,
      results,
    };
  }

  return { record, list, undoLatest, flush };
}
