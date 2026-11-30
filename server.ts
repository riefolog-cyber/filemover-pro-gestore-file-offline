/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * DEV SERVER (richiede `npm install`): Express + middleware Vite con HMR.
 * Usato da `npm run dev` (tsx server.ts).
 * Per l'avvio standalone senza dipendenze vedi server.js (usato da AVVIA_FILEMOVER.bat).
 * I due file espongono lo stesso contratto API (/api/status, /api/drives,
 * /api/list-dir, /api/create-dir, /api/browse, /api/scan, /api/execute):
 * se modifichi un endpoint, riporta la modifica anche nell'altro file.
 */

import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import { createHistoryStore } from './historyStore.js';
import {
  checkDestinationWritable,
  createBackupPath,
  getFreeBytes,
  moveToBackup,
  restoreFromBackup,
} from './fileSafety.js';

const execAsync = promisify(exec);
const isProd = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;
// Di default il server espone API che spostano/cancellano file: resta quindi
// attestato solo su loopback. Per accesso LAN occorre impostare HOST=0.0.0.0
// e autorizzare esplicitamente gli host con FILEMOVER_ALLOWED_HOSTS (vedi .env.example).
const HOST = process.env.HOST || '127.0.0.1';
const MAX_SCAN_DEPTH = 32;
const MAX_SCAN_FILES = 50000;
const MAX_EXECUTE_ITEMS = 20000;
const MAX_PREFLIGHT_PATHS = 20000;

// Timeout for the native folder-picker dialog (generous: user may take a while).
// Prevents the /api/browse request from hanging forever if the dialog gets stuck.
const BROWSE_DIALOG_OPTS = {
  timeout: 5 * 60 * 1000,
  maxBuffer: 1024 * 1024,
  killSignal: 'SIGKILL' as const,
};

// Le API spostano ed eliminano file reali: rispondono solo all'app stessa.
// Oltre al controllo sull'Origin verifichiamo l'Host: senza questo, un sito
// malevolo con DNS rebinding (il suo dominio punta a 127.0.0.1) passerebbe
// il confronto Origin/Host e potrebbe spostare file dell'utente.
function isAllowedHost(req: { headers: { host?: string } }): boolean {
  const raw = String(req.headers.host || '');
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

function isSameOriginRequest(req: {
  headers: { origin?: string; host?: string };
}): boolean {
  if (!isAllowedHost(req)) return false;
  const origin = req.headers.origin;
  if (!origin) return true; // navigazione diretta, curl, health-check del .bat
  try {
    return new URL(origin).host === (req.headers.host || '');
  } catch {
    return false; // Origin: null (es. pagine file://) non è autorizzato
  }
}

// copyFile puo' "riuscire" anche con una copia incompleta (disco pieno,
// antivirus): scriviamo prima in un file temporaneo nella stessa cartella,
// verifichiamo la dimensione e solo allora lo spostiamo sul nome finale.
// Così né una copia parziale né una sovrascrittura interrotta sono visibili.
async function copyVerified(srcPath: string, targetPath: string): Promise<void> {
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

// Registro persistente delle esecuzioni: consente di annullare l'ultima
// operazione anche dopo aver chiuso e riaperto l'app.
const HISTORY_FILE = process.env.FILEMOVER_HISTORY_FILE
  ? path.resolve(process.env.FILEMOVER_HISTORY_FILE)
  : path.join(os.homedir(), '.filemover-pro', 'history.json');
const historyStore = createHistoryStore({
  filePath: HISTORY_FILE,
  maxExecutions: 20,
  copyVerified,
});

// Risolve un percorso relativo ricevuto dal client dentro la cartella di
// destinazione: blocca "..", percorsi assoluti e lettere di unità Windows.
function resolveInsideBase(baseDir: string, relativePath: unknown): string {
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  // Le API accettano solo richieste della stessa origine (vedi isSameOriginRequest)
  app.use('/api', (req, res, next) => {
    if (!isSameOriginRequest(req)) {
      return res.status(403).json({ error: 'Richiesta bloccata: origine non autorizzata' });
    }
    next();
  });

  // API 1: Check server health, status, and quick shortcuts
  app.get('/api/status', (_req, res) => {
    const home = os.homedir();
    const quickPaths = {
      desktop: path.join(home, 'Desktop'),
      downloads: path.join(home, 'Downloads'),
      documents: path.join(home, 'Documents'),
      pictures: path.join(home, 'Pictures'),
      home,
    };

    res.json({
      connected: true,
      platform: process.platform,
      userHome: home,
      cwd: process.cwd(),
      quickPaths,
      timestamp: Date.now(),
    });
  });

  // API 1b: Get available drive letters or root paths
  app.get('/api/drives', (_req, res) => {
    try {
      const drives: Array<{ path: string; name: string }> = [];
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
            // Drive not ready or accessible
          }
        }
      } else {
        drives.push({ path: '/', name: 'File System (/)' });
        drives.push({ path: home, name: 'Cartella Personale' });
      }

      res.json({ drives });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message, drives: [] });
    }
  });

  // API 1c: List directories in a path for interactive in-app visual folder picker
  app.post('/api/list-dir', async (req, res) => {
    try {
      const { dirPath } = req.body;
      const home = os.homedir();
      let targetPath = dirPath && typeof dirPath === 'string' && dirPath.trim() ? dirPath.trim() : home;

      // On Windows if user passes "C:", normalize to "C:\"
      if (process.platform === 'win32' && /^[a-zA-Z]:$/.test(targetPath)) {
        targetPath += '\\';
      }

      const resolved = path.resolve(targetPath);
      if (!fs.existsSync(resolved)) {
        return res.status(404).json({ error: `Percorso non trovato: ${resolved}` });
      }

      const stats = await fs.promises.stat(resolved);
      if (!stats.isDirectory()) {
        return res.status(400).json({ error: `Non è una cartella: ${resolved}` });
      }

      const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
      const folders: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        // Ignore system / hidden folders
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
          folders.push({
            name,
            fullPath,
            mtimeMs: fstat.mtimeMs,
          });
        } catch {
          folders.push({
            name,
            fullPath,
            mtimeMs: 0,
          });
        }
      }

      // Sort alphabetically
      folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

      const parentPath = path.dirname(resolved) !== resolved ? path.dirname(resolved) : null;

      res.json({
        currentPath: resolved,
        parentPath,
        name: path.basename(resolved) || resolved,
        folders,
      });
    } catch (err) {
      console.error('list-dir error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // API 1d: Create new directory
  app.post('/api/create-dir', async (req, res) => {
    try {
      const { parentPath, folderName } = req.body;
      if (!parentPath || !folderName) {
        return res.status(400).json({ error: 'Percorso o nome cartella mancante' });
      }

      const cleanName = folderName.replace(/[<>:"/\\|?*]/g, '_').trim();
      if (!cleanName) {
        return res.status(400).json({ error: 'Nome cartella non valido' });
      }

      const newFolderPath = path.join(parentPath, cleanName);
      if (fs.existsSync(newFolderPath)) {
        return res.status(409).json({ error: 'Una cartella con questo nome esiste già', createdPath: newFolderPath });
      }

      await fs.promises.mkdir(newFolderPath, { recursive: true });
      res.json({ success: true, createdPath: newFolderPath, folderName: cleanName });
    } catch (err) {
      console.error('create-dir error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // API 2: Browse directory natively on host OS with GUARANTEED FOREGROUND / TOPMOST window
  app.post('/api/browse', async (_req, res) => {
    try {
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
        const psCommand = `powershell -STA -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${base64}`;

        const { stdout } = await execAsync(psCommand, BROWSE_DIALOG_OPTS);
        const selected = stdout.trim();
        if (selected && fs.existsSync(selected)) {
          return res.json({ selectedPath: selected, cancelled: false });
        }
        return res.json({ selectedPath: null, cancelled: true });
      } else if (process.platform === 'darwin') {
        // macOS AppleScript folder chooser brought to front
        const osascript = `osascript -e 'tell application "System Events" to activate' -e 'try' -e 'set f to choose folder with prompt "Seleziona cartella:"' -e 'POSIX path of f' -e 'end try'`;
        const { stdout } = await execAsync(osascript, BROWSE_DIALOG_OPTS);
        const selected = stdout.trim();
        if (selected && fs.existsSync(selected)) {
          return res.json({ selectedPath: selected, cancelled: false });
        }
        return res.json({ selectedPath: null, cancelled: true });
      } else {
        // Linux zenity or kdialog
        try {
          const { stdout } = await execAsync('zenity --file-selection --directory --title="Seleziona Cartella"', BROWSE_DIALOG_OPTS);
          const selected = stdout.trim();
          if (selected && fs.existsSync(selected)) {
            return res.json({ selectedPath: selected, cancelled: false });
          }
        } catch {
          // Zenity not installed
        }
        return res.json({ selectedPath: null, cancelled: true });
      }
    } catch (err) {
      console.error('Error during browse:', err);
      return res.status(500).json({ error: (err as Error).message, cancelled: true });
    }
  });

  // API 3: Scan a directory recursively on disk
  app.post('/api/scan', async (req, res) => {
    try {
      const { folderPath, recursive = true, maxDepth = 0 } = req.body;
      if (!folderPath || typeof folderPath !== 'string') {
        return res.status(400).json({ error: 'Percorso cartella obbligatorio' });
      }

      const resolvedPath = path.resolve(folderPath);
      if (!fs.existsSync(resolvedPath)) {
        return res.status(404).json({ error: `La cartella specificata non esiste: ${resolvedPath}` });
      }

      const stats = await fs.promises.stat(resolvedPath);
      if (!stats.isDirectory()) {
        return res.status(400).json({ error: `Il percorso non è una cartella: ${resolvedPath}` });
      }

      interface ScannedFile {
        id: string;
        name: string;
        extension: string;
        size: number;
        lastModified: number;
        relativePath: string;
        fullPath: string;
        depth: number;
      }

      const files: ScannedFile[] = [];
      let totalSize = 0;
      let truncated = false;

      // Il client può chiedere una profondità massima; in ogni caso esiste un
      // limite assoluto per non congelare il server su cartelle enormi.
      const requestedDepth = Number(maxDepth) || 0;
      const depthLimit =
        requestedDepth > 0 ? Math.min(requestedDepth, MAX_SCAN_DEPTH) : MAX_SCAN_DEPTH;

      async function scanDir(currentDir: string, currentRelative: string, depth: number) {
        if (truncated) return;
        let entries: fs.Dirent[] = [];
        try {
          entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
        } catch (readErr) {
          console.warn(`Impossibile leggere cartella ${currentDir}:`, readErr);
          return;
        }

        for (const entry of entries) {
          if (truncated) break;
          const entryFull = path.join(currentDir, entry.name);
          const entryRel = currentRelative ? `${currentRelative}/${entry.name}` : entry.name;

          // Skip system/hidden files like desktop.ini, .git, thumbs.db
          if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'thumbs.db' || entry.name.toLowerCase() === 'desktop.ini') {
            continue;
          }

          if (entry.isDirectory()) {
            if (recursive) {
              if (depth + 1 > depthLimit) {
                if (requestedDepth === 0) truncated = true; // limite di sicurezza, non scelta utente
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
              const ext = path.extname(entry.name).toLowerCase();

              files.push({
                id: `disk_${files.length}_${entry.name}`,
                name: entry.name,
                extension: ext,
                size: fileStat.size,
                lastModified: fileStat.mtimeMs,
                relativePath: entryRel,
                fullPath: entryFull,
                depth,
              });

              totalSize += fileStat.size;
            } catch {
              // Skip locked or inaccessible file
            }
          }
        }
      }

      await scanDir(resolvedPath, '', 0);

      res.json({
        folderPath: resolvedPath,
        folderName: path.basename(resolvedPath),
        totalFiles: files.length,
        totalSize,
        truncated,
        files,
      });
    } catch (err) {
      console.error('Scan error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // API 3b: quali destinazioni pianificate esistono già sul disco
  app.post('/api/preflight', async (req, res) => {
    try {
      const { destFolder, paths, totalSize } = req.body as {
        destFolder?: string;
        paths?: string[];
        totalSize?: number;
      };
      if (!destFolder || typeof destFolder !== 'string') {
        return res.status(400).json({ error: 'Cartella di destinazione mancante' });
      }

      const resolvedDest = path.resolve(destFolder);
      const list = Array.isArray(paths) ? paths.slice(0, MAX_PREFLIGHT_PATHS) : [];
      const conflicts: string[] = [];

      for (const entry of list) {
        const rel = String(entry || '');
        let target: string;
        try {
          target = resolveInsideBase(resolvedDest, rel);
        } catch {
          continue;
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

      res.json({
        destFolder: resolvedDest,
        conflicts,
        destExists: fs.existsSync(resolvedDest),
        writable,
        freeBytes,
        enoughSpace,
      });
    } catch (err) {
      console.error('preflight error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // API 3c: registro delle ultime esecuzioni (per l'annullamento)
  app.get('/api/history', (req, res) => {
    const limit = Number(req.query.limit) || 10;
    res.json({ executions: historyStore.list(limit) });
  });

  // API 3d: annulla l'ultima operazione registrata
  app.post('/api/undo', async (req, res) => {
    try {
      const { executionId } = req.body as { executionId?: string };
      const result = (await historyStore.undoLatest(
        typeof executionId === 'string' ? executionId : ''
      )) as {
        error?: string;
        status?: number;
        executionId?: string;
        restoredCount?: number;
        removedCount?: number;
        skippedCount?: number;
        errorCount?: number;
        results?: unknown[];
      };
      if (result.error) {
        return res.status(result.status || 409).json({ error: result.error });
      }
      res.json({ success: true, ...result });
    } catch (err) {
      console.error('undo error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // API 4: Real physical move/copy operation directly on disk
  app.post('/api/execute', async (req, res) => {
    try {
      const {
        operation = 'move',
        conflictResolution = 'rename',
        destFolder,
        items = [],
      }: {
        operation: 'move' | 'copy';
        conflictResolution: 'rename' | 'overwrite' | 'skip';
        destFolder: string;
        items: Array<{
          sourceFullPath: string;
          destRelativePath: string;
        }>;
        executionId?: string;
      } = req.body;

      if (!destFolder || typeof destFolder !== 'string') {
        return res.status(400).json({ error: 'Cartella di destinazione mancante' });
      }

      if (!Array.isArray(items)) {
        return res.status(400).json({ error: 'Elenco file non valido' });
      }

      if (!VALID_OPERATIONS.has(operation)) {
        return res.status(400).json({ error: 'Operazione non valida: usa "move" oppure "copy"' });
      }

      if (!VALID_CONFLICT_RESOLUTIONS.has(conflictResolution)) {
        return res.status(400).json({
          error: 'Gestione conflitti non valida: usa "rename", "overwrite" oppure "skip"',
        });
      }

      const executionId =
        typeof req.body.executionId === 'string' && req.body.executionId
          ? req.body.executionId
          : `exec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const resolvedDest = path.resolve(destFolder);
      // Ensure base destination folder exists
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
            message: `Impossibile leggere il file di origine: ${(statErr as Error).message}`,
          });
          continue;
        }

        let backupPath: string | null = null;
        let targetPathForRollback: string | null = null;
        try {
          // Il percorso relativo resta obbligatoriamente dentro la cartella di destinazione
          let targetPath = resolveInsideBase(resolvedDest, item.destRelativePath);
          targetPathForRollback = targetPath;
          const targetDir = path.dirname(targetPath);

          // Create target subdirectories if necessary
          if (!fs.existsSync(targetDir)) {
            await fs.promises.mkdir(targetDir, { recursive: true });
          }

          // Handle conflict resolution if target already exists
          if (fs.existsSync(targetPath)) {
            if (conflictResolution === 'skip') {
              skippedCount++;
              results.push({
                index: i,
                sourcePath: srcPath,
                destPath: targetPath,
                status: 'skipped',
                message: 'Saltato: file già presente nella destinazione',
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
              // Senza un backup riuscito l'overwrite viene annullato.
              backupPath = createBackupPath(
                resolvedDest,
                executionId,
                path.relative(resolvedDest, targetPath)
              );
              try {
                await moveToBackup(targetPath, backupPath, copyVerified);
              } catch (backupErr) {
                throw new Error(
                  `Impossibile salvare il file esistente prima di sovrascriverlo: ${(backupErr as Error).message}`
                );
              }
            }
          }

          // Perform operation
          if (operation === 'move') {
            try {
              // Attempt atomic rename first
              await fs.promises.rename(srcPath, targetPath);
            } catch {
              // EXDEV: dischi diversi. Copia verificata, poi rimozione dell'originale
              await copyVerified(srcPath, targetPath);
              try {
                await fs.promises.unlink(srcPath);
              } catch (unlinkErr) {
                // Non dichiarare successo se l'originale è ancora lì.
                throw new Error(
                  `Copia riuscita ma rimozione originale fallita: ${(unlinkErr as Error).message}`
                );
              }
            }
          } else {
            // Copy verificata
            await copyVerified(srcPath, targetPath);
          }

          successCount++;
          results.push({
            index: i,
            sourcePath: srcPath,
            destPath: targetPath,
            backupPath,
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
            message: `Errore durante operazione: ${(itemErr as Error).message}.${rollbackNote}`,
          });
        }
      }

      // Registro persistente: solo i file scritti davvero e ancora presenti.
      const undoableItems: Array<{
        sourcePath: string;
        destPath: string;
        size: number | null;
        mtimeMs: number | null;
        backupPath: string | null;
      }> = [];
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

      res.json({
        success: true,
        executionId,
        total: safeItems.length,
        truncated: items.length > safeItems.length,
        successCount,
        skippedCount,
        errorCount,
        results,
      });
    } catch (err) {
      console.error('Execute error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Serve Frontend
  if (!isProd) {
    // Development mode: Mount Vite middleware
    const vite = await createViteServer({
      server: { middlewareMode: true, host: HOST },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // Production mode: Serve dist folder
    const distPath = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    } else {
      // Fallback to singlefile AVVIA_FILEMOVER.html
      app.get('*', (_req, res) => {
        const singleHtml = path.resolve(process.cwd(), 'AVVIA_FILEMOVER.html');
        if (fs.existsSync(singleHtml)) {
          res.sendFile(singleHtml);
        } else {
          res.send('FileMover Pro pronto. Esegui "npm run build".');
        }
      });
    }
  }

  app.listen(Number(PORT), HOST, () => {
    console.log(`[FileMover Pro] Server attivo su http://${HOST}:${PORT}`);
  });
}

// Spegnimento pulito: il registro ha scritture differite, vanno completate.
const shutdown = (signal: string) => {
  try {
    historyStore.flush();
  } finally {
    console.log(`[FileMover Pro] Server arrestato (${signal})`);
    process.exit(0);
  }
};
process.on('exit', () => historyStore.flush());
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startServer().catch((err) => {
  console.error('[FileMover Pro] Errore di avvio server:', err);
  process.exit(1);
});
