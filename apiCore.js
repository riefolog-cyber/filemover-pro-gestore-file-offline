/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Implementazione condivisa delle API locali. La usano sia server.js (avvio
 * standalone senza dipendenze) sia server.ts (dev server Express + Vite):
 * prima erano due copie di ~800 righe che divergevano a ogni modifica, qui
 * c'è la logica e nei due file resta solo il trasporto HTTP.
 *
 * Ogni handler riceve il corpo della richiesta e restituisce { status, body },
 * senza toccare req/res: così il comportamento è identico sui due server.
 */
import { exec } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createHistoryStore } from './historyStore.js';
import {
  checkDestinationWritable,
  createBackupPath,
  getFreeBytes,
  moveToBackup,
  restoreFromBackup,
} from './fileSafety.js';

const execAsync = promisify(exec);

// Limiti di sicurezza: una cartella enorme non deve congelare il browser.
export const MAX_SCAN_DEPTH = 32;
export const MAX_SCAN_FILES = 50000;
export const MAX_EXECUTE_ITEMS = 20000;
export const MAX_PREFLIGHT_PATHS = 20000;

// Il dialogo nativo resta aperto finché l'utente non sceglie: timeout ampio
// ma non infinito, altrimenti una finestra bloccata lascia la richiesta appesa.
const BROWSE_DIALOG_OPTS = {
  timeout: 5 * 60 * 1000,
  maxBuffer: 1024 * 1024,
  killSignal: 'SIGKILL',
};

// copyFile può "riuscire" anche con una copia incompleta (disco pieno,
// antivirus): scriviamo prima in un file temporaneo nella stessa cartella,
// verifichiamo la dimensione e solo allora lo spostiamo sul nome finale.
// Così né una copia parziale né una sovrascrittura interrotta sono visibili.
export async function copyVerified(srcPath, targetPath) {
  const tmpPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.filemover-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  try {
    const srcSize = (await fs.promises.stat(srcPath)).size;
    await fs.promises.copyFile(srcPath, tmpPath);
    const copiedSize = (await fs.promises.stat(tmpPath)).size;
    if (copiedSize !== srcSize) {
      throw new Error(
        `Copia incompleta (${copiedSize} di ${srcSize} byte): file originale conservato`
      );
    }
    // rename nella stessa cartella è atomico e sostituisce il target esistente.
    await fs.promises.rename(tmpPath, targetPath);
  } finally {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
  }
}

// Le API spostano ed eliminano file reali: rispondono solo all'app stessa.
// Oltre al controllo sull'Origin verifichiamo l'Host: senza questo, un sito
// malevolo con DNS rebinding (il suo dominio punta a 127.0.0.1) passerebbe
// il confronto Origin/Host e potrebbe spostare file dell'utente.
export function isAllowedHost(req) {
  const raw = String((req.headers && req.headers.host) || '');
  const hostname = raw.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
    return true;
  }
  const extra = (process.env.FILEMOVER_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return extra.includes(hostname);
}

export function isSameOriginRequest(req) {
  if (!isAllowedHost(req)) return false;
  const origin = req.headers.origin;
  if (!origin) return true; // navigazione diretta, curl, health-check del .bat
  try {
    return new URL(origin).host === (req.headers.host || '');
  } catch {
    return false; // Origin: null (es. pagine file://) non è autorizzato
  }
}

// Nomi riservati di Windows: il file non si può creare (o crea un device),
// quindi la richiesta va rifiutata con un messaggio comprensibile.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function isWindowsReservedName(segment) {
  return process.platform === 'win32' && WINDOWS_RESERVED_NAME.test(String(segment));
}

// Risolve un percorso relativo ricevuto dal client dentro la cartella di
// destinazione: blocca "..", percorsi assoluti e lettere di unità Windows.
export function resolveInsideBase(baseDir, relativePath) {
  const raw = String(relativePath || '').replace(/\\/g, '/');
  const segments = raw.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) {
    // Senza nome file la destinazione sarebbe la cartella stessa: la modalità
    // "rinomina" sposterebbe i file FUORI dalla destinazione scelta.
    throw new Error('Percorso di destinazione non valido: manca il nome del file');
  }
  if (segments.some((s) => s === '..' || /^[a-zA-Z]:/.test(s))) {
    throw new Error('Percorso di destinazione non valido: uscita dalla cartella non consentita');
  }
  const reserved = segments.find(isWindowsReservedName);
  if (reserved) {
    throw new Error(
      `Percorso di destinazione non valido: "${reserved}" è un nome riservato di Windows`
    );
  }
  const target = path.resolve(baseDir, ...segments);
  const relative = path.relative(baseDir, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Percorso di destinazione non valido: uscita dalla cartella non consentita');
  }
  return target;
}

// Valori non riconosciuti non devono ricadere su un ramo implicito: con una
// modalità sconosciuta il file esistente verrebbe sovrascritto senza backup.
const VALID_OPERATIONS = new Set(['move', 'copy']);
const VALID_CONFLICT_RESOLUTIONS = new Set(['rename', 'overwrite', 'skip']);

export function createApi() {
  const historyFile = process.env.FILEMOVER_HISTORY_FILE
    ? path.resolve(process.env.FILEMOVER_HISTORY_FILE)
    : path.join(os.homedir(), '.filemover-pro', 'history.json');
  const historyStore = createHistoryStore({
    filePath: historyFile,
    maxExecutions: 20,
    copyVerified,
  });

  // Ordine alfabetico senza distinzione di maiuscole: su Windows 'a' e 'A'
  // devono stare vicini, non in due blocchi.
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

  return {
    historyStore,
    /** Completa le scritture differite del registro (spegnimento del server). */
    flush() {
      historyStore.flush();
    },

    /** GET /api/status */
    async status() {
      const home = os.homedir();
      return {
        status: 200,
        body: {
          connected: true,
          platform: process.platform,
          userHome: home,
          cwd: process.cwd(),
          quickPaths: {
            desktop: path.join(home, 'Desktop'),
            downloads: path.join(home, 'Downloads'),
            documents: path.join(home, 'Documents'),
            pictures: path.join(home, 'Pictures'),
            home,
          },
          timestamp: Date.now(),
        },
      };
    },

    /** GET /api/drives */
    async drives() {
      try {
        const drives = [];
        const home = os.homedir();
        if (process.platform === 'win32') {
          for (let code = 67; code <= 90; code++) {
            const letter = String.fromCharCode(code);
            const drivePath = `${letter}:\\`;
            try {
              if (fs.existsSync(drivePath)) {
                drives.push({ path: drivePath, name: `Disco Locale (${letter}:)` });
              }
            } catch {
              // Unità non pronta o non accessibile: si salta.
            }
          }
        } else {
          drives.push({ path: '/', name: 'File System (/)' });
          drives.push({ path: home, name: 'Cartella Personale' });
        }
        return { status: 200, body: { drives } };
      } catch (err) {
        return { status: 500, body: { error: err.message, drives: [] } };
      }
    },

    /** POST /api/list-dir: sottocartelle di un percorso, per il picker in-app. */
    async listDir(body) {
      try {
        const dirPath = body && body.dirPath;
        const home = os.homedir();
        let targetPath =
          dirPath && typeof dirPath === 'string' && dirPath.trim() ? dirPath.trim() : home;

        // Su Windows "C:" senza barra finale non è una cartella valida.
        if (process.platform === 'win32' && /^[a-zA-Z]:$/.test(targetPath)) {
          targetPath += '\\';
        }

        const resolved = path.resolve(targetPath);
        if (!fs.existsSync(resolved)) {
          return { status: 404, body: { error: `Percorso non trovato: ${resolved}` } };
        }

        const stats = await fs.promises.stat(resolved);
        if (!stats.isDirectory()) {
          return { status: 400, body: { error: `Non è una cartella: ${resolved}` } };
        }

        const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
        const folders = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const name = entry.name;
          // Cartelle di sistema o nascoste: inutili in un picker e lente da stat.
          if (
            name.startsWith('.') ||
            name.startsWith('$') ||
            name.toLowerCase() === 'system volume information' ||
            name.toLowerCase() === 'recovery' ||
            name.toLowerCase() === 'windows' ||
            name.toLowerCase() === 'perflogs'
          ) {
            continue;
          }
          const fullPath = path.join(resolved, name);
          try {
            const fstat = await fs.promises.stat(fullPath);
            folders.push({ name, fullPath, mtimeMs: fstat.mtimeMs });
          } catch {
            folders.push({ name, fullPath, mtimeMs: 0 });
          }
        }

        folders.sort(byName);
        const parentPath = path.dirname(resolved) !== resolved ? path.dirname(resolved) : null;
        return {
          status: 200,
          body: {
            currentPath: resolved,
            parentPath,
            name: path.basename(resolved) || resolved,
            folders,
          },
        };
      } catch (err) {
        return { status: 500, body: { error: err.message } };
      }
    },

    /** POST /api/create-dir */
    async createDir(body) {
      try {
        const parentPath = body && body.parentPath;
        const folderName = body && body.folderName;
        if (!parentPath || !folderName) {
          return { status: 400, body: { error: 'Percorso o nome cartella mancante' } };
        }

        const cleanName = String(folderName).replace(/[<>:"/\\|?*]/g, '_').trim();
        if (!cleanName || isWindowsReservedName(cleanName)) {
          return { status: 400, body: { error: 'Nome cartella non valido' } };
        }

        const newFolderPath = path.join(parentPath, cleanName);
        if (fs.existsSync(newFolderPath)) {
          return {
            status: 409,
            body: { error: 'Una cartella con questo nome esiste già', createdPath: newFolderPath },
          };
        }

        await fs.promises.mkdir(newFolderPath, { recursive: true });
        return { status: 200, body: { success: true, createdPath: newFolderPath, folderName: cleanName } };
      } catch (err) {
        return { status: 500, body: { error: err.message } };
      }
    },

    /** POST /api/browse: dialogo nativo del sistema operativo. */
    async browse() {
      try {
        let command;
        if (process.platform === 'win32') {
          const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Windows.Forms
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = 'FileMover Pro - Seleziona Cartella'
  $d.ShowNewFolderButton = $true
  $d.AutoUpgradeEnabled = $true
  $f = New-Object System.Windows.Forms.Form
  $f.TopMost = $true
  $f.StartPosition = 'Manual'
  $f.Location = New-Object System.Drawing.Point(-32000, -32000)
  $f.Size = New-Object System.Drawing.Size(1, 1)
  $f.Show()
  $f.BringToFront()
  $r = $d.ShowDialog($f)
  if ($r -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $d.SelectedPath
  }
  $f.Close()
  $f.Dispose()
  $d.Dispose()
} catch {
  $app = New-Object -ComObject Shell.Application
  $folder = $app.BrowseForFolder(0, 'FileMover Pro - Seleziona Cartella', 0x00000040 + 0x00000010, 0)
  if ($folder) {
    Write-Output $folder.Self.Path
  }
}
`;
          const base64 = Buffer.from(psScript, 'utf16le').toString('base64');
          command = `powershell -STA -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${base64}`;
        } else if (process.platform === 'darwin') {
          command = `osascript -e 'tell application "System Events" to activate' -e 'try' -e 'set f to choose folder with prompt "Seleziona cartella:"' -e 'POSIX path of f' -e 'end try'`;
        } else {
          // Linux: zenity se c'è, altrimenti l'utente resta sul campo di testo.
          command = 'zenity --file-selection --directory --title="Seleziona Cartella"';
        }

        const { stdout } = await execAsync(command, BROWSE_DIALOG_OPTS);
        const selected = (stdout || '').trim();
        if (selected && fs.existsSync(selected)) {
          return { status: 200, body: { selectedPath: selected, cancelled: false } };
        }
        return { status: 200, body: { selectedPath: null, cancelled: true } };
      } catch {
        // Annullato dall'utente, dialogo non disponibile (zenity assente) o timeout.
        return { status: 200, body: { selectedPath: null, cancelled: true } };
      }
    },

    /** POST /api/scan: elenco ricorsivo dei file sul disco. */
    async scan(body) {
      try {
        const folderPath = body && body.folderPath;
        if (!folderPath || typeof folderPath !== 'string') {
          return { status: 400, body: { error: 'Percorso cartella obbligatorio' } };
        }

        const recursive = !body || body.recursive !== false;
        const resolved = path.resolve(folderPath);
        if (!fs.existsSync(resolved)) {
          return { status: 404, body: { error: `Cartella non trovata: ${resolved}` } };
        }

        // Un file al posto della cartella produrrebbe un elenco vuoto e
        // ingannevole invece di un errore.
        const stats = await fs.promises.stat(resolved);
        if (!stats.isDirectory()) {
          return { status: 400, body: { error: `Il percorso non è una cartella: ${resolved}` } };
        }

        const files = [];
        let totalSize = 0;
        let truncated = false;

        // Il client può chiedere una profondità massima; in ogni caso esiste un
        // limite assoluto per non congelare il server su cartelle enormi.
        const requestedDepth = Number(body && body.maxDepth) || 0;
        const depthLimit =
          requestedDepth > 0 ? Math.min(requestedDepth, MAX_SCAN_DEPTH) : MAX_SCAN_DEPTH;

        async function scanDir(currentDir, currentRel, depth) {
          if (truncated) return;
          let entries = [];
          try {
            entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
          } catch {
            return; // cartella non leggibile: si prosegue con le altre
          }

          for (const entry of entries) {
            if (truncated) break;
            const entryFull = path.join(currentDir, entry.name);
            const entryRel = currentRel ? `${currentRel}/${entry.name}` : entry.name;

            if (
              entry.name.startsWith('.') ||
              entry.name.toLowerCase() === 'thumbs.db' ||
              entry.name.toLowerCase() === 'desktop.ini'
            ) {
              continue;
            }

            if (entry.isDirectory()) {
              if (recursive) {
                if (depth + 1 > depthLimit) {
                  // Limite di sicurezza (non scelta dell'utente): il client deve saperlo.
                  if (requestedDepth === 0) truncated = true;
                } else {
                  await scanDir(entryFull, entryRel, depth + 1);
                }
              }
            } else if (entry.isFile()) {
              if (files.length >= MAX_SCAN_FILES) {
                truncated = true;
                break;
              }
              try {
                const fileStat = await fs.promises.stat(entryFull);
                files.push({
                  id: `disk_${files.length}_${entry.name}`,
                  name: entry.name,
                  extension: path.extname(entry.name).toLowerCase(),
                  size: fileStat.size,
                  lastModified: fileStat.mtimeMs,
                  relativePath: entryRel,
                  fullPath: entryFull,
                  depth,
                });
                totalSize += fileStat.size;
              } catch {
                // file bloccato o sparito nel frattempo
              }
            }
          }
        }

        await scanDir(resolved, '', 0);

        return {
          status: 200,
          body: {
            folderPath: resolved,
            folderName: path.basename(resolved),
            totalFiles: files.length,
            totalSize,
            truncated,
            files,
          },
        };
      } catch (err) {
        return { status: 500, body: { error: err.message } };
      }
    },

    /** POST /api/preflight: quali destinazioni pianificate esistono già. */
    async preflight(body) {
      try {
        const destFolder = body && body.destFolder;
        const paths = body && body.paths;
        const totalSize = body && body.totalSize;
        if (!destFolder || typeof destFolder !== 'string') {
          return { status: 400, body: { error: 'Cartella di destinazione mancante' } };
        }

        const resolvedDest = path.resolve(destFolder);
        const list = Array.isArray(paths) ? paths.slice(0, MAX_PREFLIGHT_PATHS) : [];
        const conflicts = [];

        for (const entry of list) {
          const rel = String(entry || '');
          let target;
          try {
            target = resolveInsideBase(resolvedDest, rel);
          } catch {
            continue; // percorso non valido: non è un conflitto da mostrare
          }
          if (fs.existsSync(target)) conflicts.push(rel);
        }

        // Scrivibilità reale e spazio libero: evita di scoprire un disco pieno
        // o una cartella in sola lettura dopo centinaia di file.
        const [writable, freeBytes] = await Promise.all([
          checkDestinationWritable(resolvedDest),
          getFreeBytes(resolvedDest),
        ]);
        const requestedSize = Number(totalSize);
        const enoughSpace =
          Number.isFinite(requestedSize) && requestedSize > 0 && freeBytes !== null
            ? freeBytes >= requestedSize
            : null;

        return {
          status: 200,
          body: {
            destFolder: resolvedDest,
            conflicts,
            destExists: fs.existsSync(resolvedDest),
            writable,
            freeBytes,
            enoughSpace,
          },
        };
      } catch (err) {
        return { status: 500, body: { error: err.message } };
      }
    },

    /** GET /api/history: registro delle ultime esecuzioni. */
    async listHistory(limit) {
      const requested = Number(limit);
      const safeLimit =
        Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 50) : 10;
      return { status: 200, body: { executions: historyStore.list(safeLimit) } };
    },

    /** POST /api/undo: annulla l'ultima operazione registrata. */
    async undo(body) {
      try {
        const executionId = body && typeof body.executionId === 'string' ? body.executionId : '';
        const result = await historyStore.undoLatest(executionId);
        if (result.error) {
          return { status: result.status || 409, body: { error: result.error } };
        }
        return { status: 200, body: { success: true, ...result } };
      } catch (err) {
        return { status: 500, body: { error: err.message } };
      }
    },

    /** POST /api/execute: spostamento/copia reale su disco. */
    async execute(body) {
      try {
        const operation = (body && body.operation) || 'move';
        const conflictResolution = (body && body.conflictResolution) || 'rename';
        const destFolder = body && body.destFolder;
        const items = (body && body.items) || [];

        if (!destFolder || typeof destFolder !== 'string') {
          return { status: 400, body: { error: 'Cartella di destinazione mancante' } };
        }
        if (!Array.isArray(items)) {
          return { status: 400, body: { error: 'Elenco file non valido' } };
        }
        if (!VALID_OPERATIONS.has(operation)) {
          return {
            status: 400,
            body: { error: 'Operazione non valida: usa "move" oppure "copy"' },
          };
        }
        if (!VALID_CONFLICT_RESOLUTIONS.has(conflictResolution)) {
          return {
            status: 400,
            body: {
              error: 'Gestione conflitti non valida: usa "rename", "overwrite" oppure "skip"',
            },
          };
        }

        const executionId =
          body && typeof body.executionId === 'string' && body.executionId
            ? body.executionId
            : `exec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        const resolvedDest = path.resolve(destFolder);
        if (!fs.existsSync(resolvedDest)) {
          await fs.promises.mkdir(resolvedDest, { recursive: true });
        }

        const results = [];
        let successCount = 0;
        let skippedCount = 0;
        let errorCount = 0;

        // Una singola richiesta non può pianificare molte operazioni: il client
        // invia comunque un file alla volta per il progresso in tempo reale.
        const safeItems = items.slice(0, MAX_EXECUTE_ITEMS);

        for (let i = 0; i < safeItems.length; i++) {
          const item = safeItems[i];
          if (!item || typeof item !== 'object') {
            errorCount++;
            results.push({ index: i, status: 'error', message: 'Elemento non valido' });
            continue;
          }
          const srcPath = item.sourceFullPath;

          // Il percorso assoluto è obbligatorio: un percorso relativo verrebbe
          // risolto rispetto alla cartella del server, non a quella dell'utente.
          if (!srcPath || typeof srcPath !== 'string' || !path.isAbsolute(srcPath)) {
            errorCount++;
            results.push({
              index: i,
              sourcePath: srcPath,
              status: 'error',
              message: `Percorso di origine non valido: ${srcPath}`,
            });
            continue;
          }

          if (!fs.existsSync(srcPath)) {
            errorCount++;
            results.push({
              index: i,
              sourcePath: srcPath,
              status: 'error',
              message: `File di origine non trovato: ${srcPath}`,
            });
            continue;
          }

          try {
            if (!(await fs.promises.stat(srcPath)).isFile()) {
              errorCount++;
              results.push({
                index: i,
                sourcePath: srcPath,
                status: 'error',
                message: `L'origine non è un file: ${srcPath}`,
              });
              continue;
            }
          } catch (statErr) {
            errorCount++;
            results.push({
              index: i,
              sourcePath: srcPath,
              status: 'error',
              message: `Impossibile leggere il file di origine: ${statErr.message}`,
            });
            continue;
          }

          let backupPath = null;
          let targetPathForRollback = null;
          try {
            // Il percorso relativo resta obbligatoriamente dentro la cartella di destinazione
            let targetPath = resolveInsideBase(resolvedDest, item.destRelativePath);
            targetPathForRollback = targetPath;
            const targetDir = path.dirname(targetPath);

            if (!fs.existsSync(targetDir)) {
              await fs.promises.mkdir(targetDir, { recursive: true });
            }

            if (fs.existsSync(targetPath)) {
              if (conflictResolution === 'skip') {
                skippedCount++;
                results.push({
                  index: i,
                  sourcePath: srcPath,
                  destPath: targetPath,
                  status: 'skipped',
                  message: 'Saltato: file già presente',
                });
                continue;
              } else if (conflictResolution === 'rename') {
                const ext = path.extname(targetPath);
                const baseName = path.basename(targetPath, ext);
                let counter = 1;
                while (fs.existsSync(targetPath)) {
                  if (counter > 10000) {
                    throw new Error('Impossibile trovare un nome libero dopo 10000 tentativi');
                  }
                  targetPath = path.join(targetDir, `${baseName} (${counter})${ext}`);
                  counter++;
                }
              } else if (conflictResolution === 'overwrite') {
                // Con "sovrascrivi" una cartella omonima non va rimpiazzata da un
                // file: si perderebbe la struttura sotto di essa.
                if ((await fs.promises.stat(targetPath)).isDirectory()) {
                  throw new Error(
                    'Esiste già una cartella con questo nome: scegli "Rinomina" per conservarla'
                  );
                }
                // Il file che sta per essere sostituito non deve sparire: senza un
                // backup riuscito l'overwrite viene annullato.
                backupPath = createBackupPath(
                  resolvedDest,
                  executionId,
                  path.relative(resolvedDest, targetPath)
                );
                try {
                  await moveToBackup(targetPath, backupPath, copyVerified);
                } catch (backupErr) {
                  throw new Error(
                    `Impossibile salvare il file esistente prima di sovrascriverlo: ${backupErr.message}`
                  );
                }
              }
            }

            if (operation === 'move') {
              try {
                await fs.promises.rename(srcPath, targetPath);
              } catch {
                // Dischi diversi: copia verificata e solo dopo la rimozione dell'originale
                await copyVerified(srcPath, targetPath);
                try {
                  await fs.promises.unlink(srcPath);
                } catch (unlinkErr) {
                  // Non dichiarare successo se l'originale è ancora lì.
                  throw new Error(
                    `Copia riuscita ma rimozione originale fallita: ${unlinkErr.message}`
                  );
                }
              }
            } else {
              await copyVerified(srcPath, targetPath);
            }

            successCount++;
            results.push({
              index: i,
              sourcePath: srcPath,
              destPath: targetPath,
              backupPath: backupPath || null,
              status: 'success',
              message: `${operation === 'move' ? 'Spostato' : 'Copiato'} fisicamente su disco in: ${targetPath}`,
            });
          } catch (itemErr) {
            let rollbackNote = '';
            if (backupPath && targetPathForRollback) {
              try {
                const restored = await restoreFromBackup(
                  backupPath,
                  targetPathForRollback,
                  copyVerified
                );
                if (restored) rollbackNote = ' File precedente ripristinato.';
              } catch {
                rollbackNote = ` ATTENZIONE: file precedente conservato in ${backupPath}.`;
              }
            }
            errorCount++;
            results.push({
              index: i,
              sourcePath: srcPath,
              status: 'error',
              message: `Errore durante operazione: ${itemErr.message}.${rollbackNote}`,
            });
          }
        }

        // Registro persistente: solo i file scritti davvero e ancora presenti.
        const undoableItems = [];
        for (const result of results) {
          if (result.status !== 'success' || !result.destPath) continue;
          try {
            const stat = await fs.promises.stat(result.destPath);
            undoableItems.push({
              sourcePath: result.sourcePath,
              destPath: result.destPath,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              backupPath: result.backupPath || null,
            });
          } catch {
            undoableItems.push({
              sourcePath: result.sourcePath,
              destPath: result.destPath,
              size: null,
              mtimeMs: null,
              backupPath: result.backupPath || null,
            });
          }
        }
        if (undoableItems.length > 0) {
          historyStore.record({
            executionId,
            operation: operation === 'move' ? 'move' : 'copy',
            destFolder: resolvedDest,
            items: undoableItems,
          });
        }

        return {
          status: 200,
          body: {
            success: true,
            executionId,
            total: safeItems.length,
            truncated: items.length > safeItems.length,
            successCount,
            skippedCount,
            errorCount,
            results,
          },
        };
      } catch (err) {
        return { status: 500, body: { error: err.message } };
      }
    },
  };
}
