/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

// Zero-dependency pure Node.js server for instant 1-click startup on any computer.
// Usato da `npm start` e da AVVIA_FILEMOVER.bat (nessun `npm install` richiesto).
// Per lo sviluppo con HMR vedi server.ts (`npm run dev`).
// I due file espongono lo stesso contratto API (/api/status, /api/drives,
// /api/list-dir, /api/create-dir, /api/browse, /api/scan, /api/execute):
// se modifichi un endpoint, riporta la modifica anche nell'altro file.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHistoryStore } from './historyStore.js';
import {
  checkDestinationWritable,
  createBackupPath,
  getFreeBytes,
  moveToBackup,
  restoreFromBackup,
} from './fileSafety.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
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
const BROWSE_DIALOG_TIMEOUT_MS = 5 * 60 * 1000;
const BROWSE_DIALOG_OPTS = {
  timeout: BROWSE_DIALOG_TIMEOUT_MS,
  maxBuffer: 1024 * 1024,
  killSignal: 'SIGKILL',
};

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return; // non accumulare oltre il limite
      body += chunk;
      if (body.length > 50 * 1024 * 1024) {
        tooLarge = true;
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

// Le API spostano ed eliminano file reali: rispondono solo all'app stessa.
// Oltre al controllo sull'Origin verifichiamo l'Host: senza questo, un sito
// malevolo con DNS rebinding (il suo dominio punta a 127.0.0.1) passerebbe
// il confronto Origin/Host e potrebbe spostare file dell'utente.
function isAllowedHost(req) {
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

function isSameOriginRequest(req) {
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
// Così né una copia parziale né un sovrascrittura interrotta sono visibili.
async function copyVerified(srcPath, targetPath) {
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
// operazione anche dopo aver chiuso e riaperto l'app. Il percorso è
// sovrascrivibile (utile ai test) con FILEMOVER_HISTORY_FILE.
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
function resolveInsideBase(baseDir, relativePath) {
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

const server = http.createServer((req, res) => {
  // Un rifiuto non gestito lascerebbe la richiesta appesa (o, con uno stream
  // di file, farebbe terminare il processo): qui si risponde sempre qualcosa.
  handleRequest(req, res).catch((err) => {
    console.error('[FileMover Pro] Errore non gestito:', err);
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, 500, { error: 'Errore interno del server' });
  });
});

async function handleRequest(req, res) {
  // req.url è controllato dal client: una forma assoluta tipo "http://["
  // farebbe lanciare new URL() e ucciderebbe l'intero processo. Base fissa
  // (non l'Host della richiesta) e risposta 400 invece del crash.
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    sendJson(res, 400, { error: 'Richiesta non valida' });
    return;
  }

  // Preflight: nessuna intestazione CORS permissiva, l'app è servita dalla stessa origine
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Le API accettano solo richieste della stessa origine (vedi isSameOriginRequest)
  if (pathname.startsWith('/api/') && !isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'Richiesta bloccata: origine non autorizzata' });
    return;
  }

  // API 1: /api/status
  if (pathname === '/api/status' && req.method === 'GET') {
    const home = os.homedir();
    const quickPaths = {
      desktop: path.join(home, 'Desktop'),
      downloads: path.join(home, 'Downloads'),
      documents: path.join(home, 'Documents'),
      pictures: path.join(home, 'Pictures'),
      home,
    };
    sendJson(res, 200, {
      connected: true,
      platform: process.platform,
      userHome: home,
      cwd: process.cwd(),
      quickPaths,
      timestamp: Date.now(),
    });
    return;
  }

  // API 1b: /api/drives
  if (pathname === '/api/drives' && req.method === 'GET') {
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
          } catch {}
        }
      } else {
        drives.push({ path: '/', name: 'File System (/)' });
        drives.push({ path: home, name: 'Cartella Personale' });
      }
      sendJson(res, 200, { drives });
    } catch (err) {
      sendJson(res, 500, { error: err.message, drives: [] });
    }
    return;
  }

  // API 1c: /api/list-dir
  if (pathname === '/api/list-dir' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const home = os.homedir();
      let targetPath = body && body.dirPath && typeof body.dirPath === 'string' && body.dirPath.trim() ? body.dirPath.trim() : home;

      if (process.platform === 'win32' && /^[a-zA-Z]:$/.test(targetPath)) {
        targetPath += '\\';
      }

      const resolved = path.resolve(targetPath);
      if (!fs.existsSync(resolved)) {
        sendJson(res, 404, { error: `Percorso non trovato: ${resolved}` });
        return;
      }

      const stats = await fs.promises.stat(resolved);
      if (!stats.isDirectory()) {
        sendJson(res, 400, { error: `Non è una cartella: ${resolved}` });
        return;
      }

      const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
      const folders = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const name = entry.name;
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

      folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      const parentPath = path.dirname(resolved) !== resolved ? path.dirname(resolved) : null;

      sendJson(res, 200, {
        currentPath: resolved,
        parentPath,
        name: path.basename(resolved) || resolved,
        folders,
      });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  // API 1d: /api/create-dir
  if (pathname === '/api/create-dir' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const { parentPath, folderName } = body || {};
      if (!parentPath || !folderName) {
        sendJson(res, 400, { error: 'Percorso o nome cartella mancante' });
        return;
      }

      const cleanName = folderName.replace(/[<>:"/\\|?*]/g, '_').trim();
      if (!cleanName) {
        sendJson(res, 400, { error: 'Nome cartella non valido' });
        return;
      }

      const newFolderPath = path.join(parentPath, cleanName);
      if (fs.existsSync(newFolderPath)) {
        sendJson(res, 409, { error: 'Una cartella con questo nome esiste già', createdPath: newFolderPath });
        return;
      }

      await fs.promises.mkdir(newFolderPath, { recursive: true });
      sendJson(res, 200, { success: true, createdPath: newFolderPath, folderName: cleanName });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  // API 2: /api/browse
  if (pathname === '/api/browse' && req.method === 'POST') {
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

        exec(psCommand, BROWSE_DIALOG_OPTS, (err, stdout) => {
          if (err) {
            sendJson(res, 200, { selectedPath: null, cancelled: true });
            return;
          }
          const selected = stdout ? stdout.trim() : '';
          if (selected && fs.existsSync(selected)) {
            sendJson(res, 200, { selectedPath: selected, cancelled: false });
          } else {
            sendJson(res, 200, { selectedPath: null, cancelled: true });
          }
        });
        return;
      } else if (process.platform === 'darwin') {
        const osascript = `osascript -e 'tell application "System Events" to activate' -e 'try' -e 'set f to choose folder with prompt "Seleziona cartella:"' -e 'POSIX path of f' -e 'end try'`;
        exec(osascript, BROWSE_DIALOG_OPTS, (_err, stdout) => {
          const selected = stdout.trim();
          sendJson(res, 200, { selectedPath: selected || null, cancelled: !selected });
        });
        return;
      } else {
        exec('zenity --file-selection --directory', BROWSE_DIALOG_OPTS, (_err, stdout) => {
          const selected = stdout.trim();
          sendJson(res, 200, { selectedPath: selected || null, cancelled: !selected });
        });
        return;
      }
    } catch {
      sendJson(res, 200, { selectedPath: null, cancelled: true });
      return;
    }
  }

  // API 3: /api/scan
  if (pathname === '/api/scan' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const { folderPath, recursive = true, maxDepth = 0 } = body;
      if (!folderPath) {
        sendJson(res, 400, { error: 'Percorso obbligatorio' });
        return;
      }

      const resolved = path.resolve(folderPath);
      if (!fs.existsSync(resolved)) {
        sendJson(res, 404, { error: `Cartella non trovata: ${resolved}` });
        return;
      }

      const files = [];
      let totalSize = 0;
      let truncated = false;

      // Il client può chiedere una profondità massima; in ogni caso esiste un
      // limite assoluto per non congelare il server su cartelle enormi.
      const requestedDepth = Number(maxDepth) || 0;
      const depthLimit =
        requestedDepth > 0 ? Math.min(requestedDepth, MAX_SCAN_DEPTH) : MAX_SCAN_DEPTH;

      async function scanDir(currentDir, currentRel, depth) {
        if (truncated) return;
        let entries = [];
        try {
          entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
        } catch {
          return;
        }

        for (const entry of entries) {
          if (truncated) break;
          const entryFull = path.join(currentDir, entry.name);
          const entryRel = currentRel ? `${currentRel}/${entry.name}` : entry.name;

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
              // skip
            }
          }
        }
      }

      await scanDir(resolved, '', 0);

      sendJson(res, 200, {
        folderPath: resolved,
        folderName: path.basename(resolved),
        totalFiles: files.length,
        totalSize,
        truncated,
        files,
      });
      return;
    } catch (err) {
      sendJson(res, 500, { error: err.message });
      return;
    }
  }

  // API 3b: /api/preflight - quali destinazioni pianificate esistono già sul disco
  if (pathname === '/api/preflight' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const { destFolder, paths, totalSize } = body || {};
      if (!destFolder || typeof destFolder !== 'string') {
        sendJson(res, 400, { error: 'Cartella di destinazione mancante' });
        return;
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

      sendJson(res, 200, {
        destFolder: resolvedDest,
        conflicts,
        destExists: fs.existsSync(resolvedDest),
        writable,
        freeBytes,
        enoughSpace,
      });
      return;
    } catch (err) {
      sendJson(res, 500, { error: err.message });
      return;
    }
  }

  // API 3c: registro delle ultime esecuzioni (per l'annullamento)
  if (pathname === '/api/history' && req.method === 'GET') {
    const requestUrl = new URL(req.url, 'http://localhost');
    const limit = Number(requestUrl.searchParams.get('limit')) || 10;
    sendJson(res, 200, { executions: historyStore.list(limit) });
    return;
  }

  // API 3d: annulla l'ultima operazione registrata
  if (pathname === '/api/undo' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const executionId =
        body && typeof body.executionId === 'string' ? body.executionId : '';
      const result = await historyStore.undoLatest(executionId);
      if (result.error) {
        sendJson(res, result.status || 409, { error: result.error });
        return;
      }
      sendJson(res, 200, { success: true, ...result });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  // API 4: /api/execute
  if (pathname === '/api/execute' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const {
        operation = 'move',
        conflictResolution = 'rename',
        destFolder,
        items = [],
      } = body;

      if (!destFolder || typeof destFolder !== 'string') {
        sendJson(res, 400, { error: 'Cartella di destinazione mancante' });
        return;
      }

      if (!Array.isArray(items)) {
        sendJson(res, 400, { error: 'Elenco file non valido' });
        return;
      }

      if (!VALID_OPERATIONS.has(operation)) {
        sendJson(res, 400, { error: 'Operazione non valida: usa "move" oppure "copy"' });
        return;
      }

      if (!VALID_CONFLICT_RESOLUTIONS.has(conflictResolution)) {
        sendJson(res, 400, {
          error: 'Gestione conflitti non valida: usa "rename", "overwrite" oppure "skip"',
        });
        return;
      }

      const executionId =
        typeof body.executionId === 'string' && body.executionId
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
            message: `Errore: ${itemErr.message}.${rollbackNote}`,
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

      sendJson(res, 200, {
        success: true,
        executionId,
        total: safeItems.length,
        truncated: items.length > safeItems.length,
        successCount,
        skippedCount,
        errorCount,
        results,
      });
      return;
    } catch (err) {
      sendJson(res, 500, { error: err.message });
      return;
    }
  }

  // Static File Serving (limitato a dist/, altrimenti al build single-file)
  const distRoot = path.join(__dirname, 'dist');
  const rawRel = pathname === '/' ? 'index.html' : pathname.replace(/^[/\\]+/, '');
  let requestedRel = rawRel;
  try {
    requestedRel = decodeURIComponent(rawRel);
  } catch {
    // percent-encoding non valido: si usa il valore grezzo
  }
  const candidate = path.join(distRoot, ...requestedRel.split(/[/\\]/).filter(Boolean));
  const insideDist = candidate === distRoot || candidate.startsWith(distRoot + path.sep);
  const isServedFile = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false; // permessi, symlink rotto, percorso sparito
    }
  };
  let filePath = insideDist && isServedFile(candidate)
    ? candidate
    : path.join(__dirname, 'AVVIA_FILEMOVER.html');

  if (isServedFile(filePath)) {
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
    };
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
    // Un errore di lettura (file rimosso nel frattempo, permessi) non deve
    // diventare un evento 'error' non gestito e spegnere il server.
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('File not found');
  }
}

// Spegnimento pulito: il registro ha scritture differite, vanno completate.
const shutdown = (signal) => {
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

server.listen(Number(PORT), HOST, () => {
  console.log(`[FileMover Pro] Server locale pronto su http://${HOST}:${PORT}`);
});
