/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Test di regressione senza dipendenze extra: `npm test` (tsx).
 * Copre la logica di conflitto condivisa e le garanzie di sicurezza del server.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  backupExistingNativeFile,
  calculateBaseDestination,
  calculateDestination,
  exportMovedZip,
  generateBashScript,
  resolveNativeConflict,
  generateBatchScript,
  generatePowerShellScript,
  isActionableFile,
  plannedPreflightPaths,
} from '../src/utils/fileSystem';
import type { DestinationSettings, FileItem, FolderDestination, FolderSource } from '../src/types/fileMover';
import {
  NESTED_FOLDER_MESSAGE,
  NATIVE_SOURCE_SERVER_DEST_MESSAGE,
  SAME_FOLDER_MESSAGE,
  SERVER_SOURCE_NATIVE_DEST_MESSAGE,
  WEBKIT_MOVE_MESSAGE,
  folderRelation,
  resolveExecutionPlan,
} from '../src/utils/executionMode';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Registro isolato: i test non devono toccare la cronologia reale dell'utente.
const historyFile = path.join(os.tmpdir(), `fm-history-${process.pid}-${Date.now()}.json`);
let passed = 0;
let failed = 0;

function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`PASS ${name}`);
    })
    .catch((err) => {
      failed++;
      console.error(`FAIL ${name} :: ${err instanceof Error ? err.message : String(err)}`);
    });
}

const settings: DestinationSettings = {
  operation: 'move',
  strategy: 'flatten',
  customSubfolderName: '',
  conflictResolution: 'rename',
};
const file = {
  name: 'fattura.pdf',
  extension: '.pdf',
  relativePath: 'fattura.pdf',
  lastModified: Date.now(),
};

async function clientTests() {
  await test('percorso base stabile prima dei conflitti', () => {
    assert.equal(calculateBaseDestination(file, 'Dest', settings).relativePath, 'fattura.pdf');
  });

  await test('conflitti su disco (anche "(1)") -> nome finale "(2)"', () => {
    const taken = new Set(['fattura.pdf', 'fattura (1).pdf']);
    const result = calculateDestination(file, 'Dest', settings, taken);
    assert.equal(result.fileName, 'fattura (2).pdf');
    assert.equal(result.destinationPath, 'Dest/fattura (2).pdf');
    assert.equal(result.hasConflict, true);
  });

  await test('skip e overwrite rispettano la strategia', () => {
    const skip = calculateDestination(file, 'Dest', { ...settings, conflictResolution: 'skip' }, new Set(['fattura.pdf']));
    assert.equal(skip.willSkip, true);
    const overwrite = calculateDestination(file, 'Dest', { ...settings, conflictResolution: 'overwrite' }, new Set(['fattura.pdf']));
    assert.equal(overwrite.fileName, 'fattura.pdf');
    assert.equal(overwrite.hasConflict, true);
  });

  await test('preflight include i candidati di rinomina e rispetta il limite', () => {
    const paths = plannedPreflightPaths(['a.pdf'], 'rename', 3, 5);
    assert.deepEqual(paths, ['a.pdf', 'a (1).pdf', 'a (2).pdf']);
    assert.deepEqual(plannedPreflightPaths(['a.pdf'], 'skip', 100, 5), ['a.pdf']);
  });

  await test('file saltati non sono eseguibili', () => {
    const base = { ...file, selectedForAction: true, matchesFilter: true } as FileItem;
    assert.equal(isActionableFile(base), true);
    assert.equal(isActionableFile({ ...base, selectedForAction: false }), false);
    assert.equal(isActionableFile({ ...base, matchesFilter: false }), false);
    assert.equal(isActionableFile({ ...base, willSkip: true }), false);
  });

  await test('script generati applicano la strategia di conflitto', () => {
    const item = {
      ...file, id: 'x', size: 3, depth: 0,
      calculatedDestination: 'Dest/fattura.pdf', calculatedFilename: 'fattura.pdf',
      selectedForAction: true, matchesFilter: true, matchedRules: [], unmatchedRules: [],
    } as FileItem;
    const ps = generatePowerShellScript([item], 'Origine', settings);
    assert.match(ps, /function Get-FreeTarget/);
    assert.match(ps, /-Mode 'rename'/);
    const sh = generateBashScript([item], 'Origine', settings);
    assert.match(sh, /resolve_target\(\)/);
    assert.match(sh, /\$\{leaf##\*\.\}/);
    const bat = generateBatchScript([item], 'Origine', { ...settings, conflictResolution: 'skip' });
    assert.match(bat, /:FM_RESOLVE/);
    assert.match(bat, /"skip"/);
  });

  await test('nativa: la rinomina si ferma dopo il limite invece di ciclare', async () => {
    const alwaysTaken = {
      getFileHandle: async () => ({ getFile: async () => new Blob([]) }),
    } as unknown as FileSystemDirectoryHandle;
    await assert.rejects(
      () => resolveNativeConflict(alwaysTaken, 'fattura.pdf', 'rename'),
      /dopo 10000 tentativi/
    );
  });

  await test('nativa: il file sovrascritto viene copiato prima del cambio', async () => {
    type FakeFile = { content: string };
    type FakeDir = { files: Map<string, FakeFile>; dirs: Map<string, FakeDir> };
    const makeDir = (): FakeDir => ({ files: new Map(), dirs: new Map() });
    const handleFor = (dir: FakeDir): FileSystemDirectoryHandle =>
      ({
        getFileHandle: async (name: string, opts?: { create?: boolean }) => {
          let entry = dir.files.get(name);
          if (!entry && !opts?.create) throw new Error(`NotFoundError: ${name}`);
          if (!entry) {
            entry = { content: '' };
            dir.files.set(name, entry);
          }
          const target = entry;
          return {
            getFile: async () => new Blob([target.content]),
            createWritable: async () => ({
              write: async (data: Blob) => { target.content = await data.text(); },
              close: async () => {},
              abort: async () => {},
            }),
          };
        },
        getDirectoryHandle: async (name: string, opts?: { create?: boolean }) => {
          let sub = dir.dirs.get(name);
          if (!sub && !opts?.create) throw new Error(`NotFoundError: ${name}`);
          if (!sub) {
            sub = makeDir();
            dir.dirs.set(name, sub);
          }
          return handleFor(sub);
        },
      }) as unknown as FileSystemDirectoryHandle;

    const dest = makeDir();
    dest.files.set('note.txt', { content: 'versione vecchia' });

    const backupPath = await backupExistingNativeFile(handleFor(dest), 'note.txt', 'exec_1');
    assert.equal(backupPath, '.filemover-backup/exec_1/note.txt');
    assert.equal(dest.files.get('note.txt')?.content, 'versione vecchia');
    assert.equal(
      dest.dirs.get('.filemover-backup')?.dirs.get('exec_1')?.files.get('note.txt')?.content,
      'versione vecchia'
    );

    // Stesso run e stesso nome (es. appiattimento di omonimi): la seconda copia
    // non deve sovrascrivere la prima, che è l'originale vero.
    dest.files.set('note.txt', { content: 'seconda versione' });
    const secondBackup = await backupExistingNativeFile(handleFor(dest), 'note.txt', 'exec_1');
    assert.equal(secondBackup, '.filemover-backup/exec_1/note (1).txt');
    const run = dest.dirs.get('.filemover-backup')?.dirs.get('exec_1');
    assert.equal(run?.files.get('note.txt')?.content, 'versione vecchia');
    assert.equal(run?.files.get('note (1).txt')?.content, 'seconda versione');

    // Nessun file da sovrascrivere: nessuna cartella di backup creata.
    const empty = makeDir();
    assert.equal(await backupExistingNativeFile(handleFor(empty), 'nuovo.txt', 'exec_2'), null);
    assert.equal(empty.dirs.size, 0);
  });

  await test('nativa: un backup non riuscito blocca la sovrascrittura', async () => {
    const unreadable = {
      getFileHandle: async () => ({
        getFile: async () => { throw new Error('lettura negata dal sistema'); },
      }),
    } as unknown as FileSystemDirectoryHandle;
    await assert.rejects(
      () => backupExistingNativeFile(unreadable, 'note.txt', 'exec_3'),
      /lettura negata dal sistema/
    );
  });

  await test('ZIP: una selezione enorme viene rifiutata con un messaggio chiaro', async () => {
    const huge = {
      ...file, id: 'huge', size: 2 * 1024 ** 3, depth: 0,
      calculatedDestination: 'Dest/huge.bin', calculatedFilename: 'huge.bin',
      selectedForAction: true, matchesFilter: true, matchedRules: [], unmatchedRules: [],
    } as FileItem;
    await assert.rejects(
      () => exportMovedZip([huge], 'Dest'),
      /troppo grande per un archivio ZIP in memoria/
    );
  });

  const serverSource: FolderSource = {
    name: 'Foto',
    type: 'server',
    fullPath: 'C:\\Users\\me\\Foto',
    totalFiles: 1,
    totalSize: 10,
  };
  const serverDest: FolderDestination = {
    name: 'Archivio',
    type: 'server',
    fullPath: 'C:\\Users\\me\\Archivio',
  };
  const nativeDest: FolderDestination = {
    name: 'Archivio',
    type: 'native',
    handle: {} as FileSystemDirectoryHandle,
  };

  await test('piano: server + server resta sul server', () => {
    const plan = resolveExecutionPlan({
      source: serverSource,
      destination: serverDest,
      operation: 'move',
      serverConnected: true,
    });
    assert.equal(plan.mode, 'server');
    assert.equal(plan.issue, null);
  });

  await test('piano: stessa cartella e annidamento bloccati', () => {
    const same = resolveExecutionPlan({
      source: serverSource,
      destination: { name: 'Foto', type: 'server', fullPath: 'C:\\Users\\me\\Foto' },
      operation: 'move',
      serverConnected: true,
    });
    assert.equal(same.issue, SAME_FOLDER_MESSAGE);

    const nested = resolveExecutionPlan({
      source: serverSource,
      destination: { name: 'Archivio', type: 'server', fullPath: 'C:\\Users\\me\\Foto\\Archivio' },
      operation: 'move',
      serverConnected: true,
    });
    assert.equal(nested.issue, NESTED_FOLDER_MESSAGE);
    assert.equal(folderRelation('/a/b', '/a/b/c'), 'nested');
    assert.equal(folderRelation('/a/b', '/a/c'), 'separate');
  });

  await test('piano: origine server + destinazione browser bloccata', () => {
    const plan = resolveExecutionPlan({
      source: serverSource,
      destination: nativeDest,
      operation: 'copy',
      serverConnected: true,
    });
    assert.equal(plan.mode, 'none');
    assert.equal(plan.issue, SERVER_SOURCE_NATIVE_DEST_MESSAGE);
  });

  await test('piano: spostamento da origine webkit senza handle bloccato, copia no', () => {
    const webkit: FolderSource = { name: 'Foto', type: 'webkit', totalFiles: 1, totalSize: 10 };
    const move = resolveExecutionPlan({
      source: webkit,
      destination: nativeDest,
      operation: 'move',
      serverConnected: false,
    });
    assert.equal(move.issue, WEBKIT_MOVE_MESSAGE);

    const copy = resolveExecutionPlan({
      source: webkit,
      destination: nativeDest,
      operation: 'copy',
      serverConnected: false,
    });
    assert.equal(copy.mode, 'native');
    assert.equal(copy.issue, null);
  });

  await test('piano: origine browser + destinazione su percorso server bloccata', () => {
    const native: FolderSource = { name: 'Foto', type: 'native', totalFiles: 1, totalSize: 10 };
    const plan = resolveExecutionPlan({
      source: native,
      destination: serverDest,
      operation: 'copy',
      serverConnected: true,
    });
    assert.equal(plan.issue, NATIVE_SOURCE_SERVER_DEST_MESSAGE);
  });
}

/** Esegue davvero gli script generati: i match di stringa non bastano. */
async function generatedScriptTests() {
  const item = {
    ...file, id: 'x', size: 3, depth: 0,
    calculatedDestination: 'Dest/fattura.pdf', calculatedFilename: 'fattura.pdf',
    selectedForAction: true, matchesFilter: true, matchedRules: [], unmatchedRules: [],
  } as FileItem;

  const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const bashCmd = process.platform === 'win32'
    ? (fs.existsSync(gitBash) ? gitBash : null)
    : 'bash';

  for (const mode of ['rename', 'skip', 'overwrite'] as const) {
    await test(`script Bash esegue correttamente la modalità ${mode}`, () => {
      if (!bashCmd) return; // nessun bash utilizzabile (es. solo stub WSL senza distro)
      const cfg = { ...settings, operation: 'copy' as const, conflictResolution: mode };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-bash-test-'));
      try {
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.mkdirSync(path.join(tmp, 'Dest'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src', file.name), 'new');
        fs.writeFileSync(path.join(tmp, 'Dest', file.name), 'old');
        fs.writeFileSync(path.join(tmp, 'Dest', 'fattura (1).pdf'), 'old1');
        const script = generateBashScript([item], 'src', cfg);
        const scriptPath = path.join(tmp, 'run.sh');
        fs.writeFileSync(scriptPath, script);
        const posixScript = `/${scriptPath.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => d.toLowerCase())}`;
        const run = spawnSync(bashCmd, [posixScript], { cwd: tmp, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        const expected = mode === 'rename' ? 'fattura (2).pdf' : file.name;
        assert.equal(fs.readFileSync(path.join(tmp, 'Dest', expected), 'utf8'), mode === 'skip' ? 'old' : 'new');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    await test(`script PowerShell esegue correttamente la modalità ${mode}`, () => {
      if (process.platform !== 'win32') return;
      const cfg = { ...settings, operation: 'copy' as const, conflictResolution: mode };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-ps-test-'));
      try {
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.mkdirSync(path.join(tmp, 'Dest'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src', file.name), 'new');
        fs.writeFileSync(path.join(tmp, 'Dest', file.name), 'old');
        fs.writeFileSync(path.join(tmp, 'Dest', 'fattura (1).pdf'), 'old1');
        const script = generatePowerShellScript([item], 'src', cfg);
        const scriptPath = path.join(tmp, 'run.ps1');
        fs.writeFileSync(scriptPath, script, 'utf8'); // identico al download dell'app
        const run = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
          cwd: tmp, encoding: 'utf8',
        });
        assert.equal(run.status, 0, run.stderr);
        const expected = mode === 'rename' ? 'fattura (2).pdf' : file.name;
        assert.equal(fs.readFileSync(path.join(tmp, 'Dest', expected), 'utf8'), mode === 'skip' ? 'old' : 'new');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    await test(`script Batch esegue correttamente la modalità ${mode}`, () => {
      if (process.platform !== 'win32') return;
      const cfg = { ...settings, operation: 'copy' as const, conflictResolution: mode };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-bat-test-'));
      try {
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.mkdirSync(path.join(tmp, 'Dest'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src', file.name), 'new');
        fs.writeFileSync(path.join(tmp, 'Dest', file.name), 'old');
        fs.writeFileSync(path.join(tmp, 'Dest', 'fattura (1).pdf'), 'old1');
        const script = generateBatchScript([item], 'src', cfg);
        const scriptPath = path.join(tmp, 'run.bat');
        fs.writeFileSync(scriptPath, script);
        const run = spawnSync('cmd.exe', ['/c', scriptPath], { cwd: tmp, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        // Il nome con parentesi non deve far eseguire rami multipli (bug storico)
        assert.doesNotMatch(run.stdout || '', /\[AVVISO\]/);
        const expected = mode === 'rename' ? 'fattura (2).pdf' : file.name;
        assert.equal(fs.readFileSync(path.join(tmp, 'Dest', expected), 'utf8'), mode === 'skip' ? 'old' : 'new');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
}

async function serverTests() {
  const port = 39000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), FILEMOVER_HISTORY_FILE: historyFile },
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout.on('data', (d) => (output += d));
  server.stderr.on('data', (d) => (output += d));

  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`${base}/api/status`)).ok) { ready = true; break; }
      } catch {}
      await sleep(100);
    }
    await test('server avviato esclusivamente su loopback', () => {
      assert.equal(ready, true, output.trim());
    });

    await test('URL malformato non uccide il server', async () => {
      const raw = await new Promise<string>((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.write(`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
        });
        let data = '';
        socket.on('data', (d) => (data += d));
        socket.on('close', () => resolve(data));
        socket.on('error', () => resolve(data));
        setTimeout(() => {
          socket.destroy();
          resolve(data);
        }, 2000);
      });
      assert.match(raw, /^HTTP\/1\.1 400/);
      assert.equal((await fetch(`${base}/api/status`)).ok, true);
    });

    await test('Origin estraneo e Host rebinding respinti', async () => {
      const badOrigin = await post(`${base}/api/execute`, {}, { Origin: 'http://evil.example' });
      assert.equal(badOrigin.status, 403);
      const rebinding = await fetch(`${base}/api/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'evil.example', Origin: 'http://evil.example' },
        body: '{}',
      });
      assert.equal(rebinding.status, 403);
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-test-'));
    const src = path.join(tmp, 'src');
    const dst = path.join(tmp, 'dst');
    const deep = path.join(src, 'a', 'b', 'c');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(src, 'root.txt'), 'root');
    fs.writeFileSync(path.join(deep, 'deep.txt'), 'deep');

    await test('scan rispetta maxDepth', async () => {
      const all = await (await post(`${base}/api/scan`, { folderPath: src })).json();
      assert.equal(all.totalFiles, 2);
      assert.equal(all.truncated, false);
      const limited = await (await post(`${base}/api/scan`, { folderPath: src, maxDepth: 1 })).json();
      assert.equal(limited.totalFiles, 1);
    });

    await test('preflight segnala scrivibilità e spazio', async () => {
      const res = await (await post(`${base}/api/preflight`, {
        destFolder: tmp, paths: [], totalSize: 10,
      })).json();
      assert.equal(res.writable, true);
      assert.equal(res.destExists, true);
      assert.ok(res.freeBytes === null || typeof res.freeBytes === 'number');

      const huge = await (await post(`${base}/api/preflight`, {
        destFolder: tmp, paths: [], totalSize: 1e15,
      })).json();
      if (typeof huge.freeBytes === 'number') {
        assert.equal(huge.enoughSpace, false);
      }
    });

    await test('conflitto risolto con suffisso progressivo', async () => {
      const body = { operation: 'copy', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: path.join(src, 'root.txt'), destRelativePath: 'root.txt' }] };
      const first = await (await post(`${base}/api/execute`, body)).json();
      assert.equal(first.successCount, 1);
      const second = await (await post(`${base}/api/execute`, body)).json();
      assert.equal(second.errorCount, 0);
      assert.match(second.results[0].destPath, /root \(1\)\.txt$/);
      assert.deepEqual(fs.readdirSync(dst).sort(), ['root (1).txt', 'root.txt']);
    });

    await test('overwrite atomico: nessun file temporaneo residuo', async () => {
      const result = await (await post(`${base}/api/execute`, {
        operation: 'copy', conflictResolution: 'overwrite', destFolder: dst,
        items: [{ sourceFullPath: path.join(deep, 'deep.txt'), destRelativePath: 'root.txt' }],
      })).json();
      assert.equal(result.errorCount, 0, JSON.stringify(result.results));
      assert.equal(fs.readFileSync(path.join(dst, 'root.txt'), 'utf8'), 'deep');
      assert.deepEqual(fs.readdirSync(dst).filter((f) => f.includes('.tmp')), []);
    });

    await test('path traversal nella destinazione bloccato', async () => {
      const result = await (await post(`${base}/api/execute`, {
        operation: 'copy', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: path.join(src, 'root.txt'), destRelativePath: '../escaped.txt' }],
      })).json();
      assert.equal(result.errorCount, 1);
      assert.equal(fs.existsSync(path.join(tmp, 'escaped.txt')), false);
    });

    await test('richiesta execute malformata non provoca 500', async () => {
      const notArray = await post(`${base}/api/execute`, { destFolder: dst, items: 'nope' });
      assert.equal(notArray.status, 400);

      const nullItem = await (await post(`${base}/api/execute`, {
        operation: 'copy', destFolder: dst, items: [null],
      })).json();
      assert.equal(nullItem.errorCount, 1);
    });

    await test('scan di un file e API sconosciuta rispondono con un errore esplicito', async () => {
      // Un file al posto della cartella non deve produrre un elenco vuoto.
      const onFile = await post(`${base}/api/scan`, { folderPath: path.join(src, 'root.txt') });
      assert.equal(onFile.status, 400);
      const missing = await post(`${base}/api/scan`, { folderPath: path.join(tmp, 'non-esiste') });
      assert.equal(missing.status, 404);

      const unknown = await post(`${base}/api/non-esiste`, {});
      assert.equal(unknown.status, 404);
      assert.match((await unknown.json()).error, /API non trovata/);
    });

    await test('nomi riservati di Windows rifiutati prima di toccare il disco', async () => {
      if (process.platform !== 'win32') return; // nomi validi su Linux/macOS
      const run = await (await post(`${base}/api/execute`, {
        operation: 'copy', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: path.join(src, 'root.txt'), destRelativePath: 'CON.txt' }],
      })).json();
      assert.equal(run.errorCount, 1);
      assert.match(run.results[0].message, /nome riservato/);

      const created = await post(`${base}/api/create-dir`, { parentPath: tmp, folderName: 'aux' });
      assert.equal(created.status, 400);
    });

    await test('modalità non riconosciute vengono rifiutate senza toccare i file', async () => {
      const intatto = path.join(dst, 'intatto.txt');
      fs.writeFileSync(intatto, 'intatto');
      const item = { sourceFullPath: path.join(src, 'root.txt'), destRelativePath: 'intatto.txt' };

      const badConflict = await post(`${base}/api/execute`, {
        operation: 'copy', conflictResolution: 'sovrascrivi', destFolder: dst, items: [item],
      });
      assert.equal(badConflict.status, 400);
      assert.equal(fs.readFileSync(intatto, 'utf8'), 'intatto');

      const badOperation = await post(`${base}/api/execute`, {
        operation: 'sposta', conflictResolution: 'overwrite', destFolder: dst, items: [item],
      });
      assert.equal(badOperation.status, 400);
      assert.equal(fs.readFileSync(intatto, 'utf8'), 'intatto');
    });

    await test('percorsi non validi non modificano la destinazione', async () => {
      const before = fs.readdirSync(dst).sort();

      const emptyRel = await (await post(`${base}/api/execute`, {
        operation: 'copy', conflictResolution: 'overwrite', destFolder: dst,
        items: [{ sourceFullPath: path.join(src, 'root.txt'), destRelativePath: '' }],
      })).json();
      assert.equal(emptyRel.errorCount, 1);
      assert.deepEqual(fs.readdirSync(dst).sort(), before);

      const relativeSrc = await (await post(`${base}/api/execute`, {
        operation: 'copy', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: 'root.txt', destRelativePath: 'relativo.txt' }],
      })).json();
      assert.equal(relativeSrc.errorCount, 1);
      assert.equal(fs.existsSync(path.join(dst, 'relativo.txt')), false);

      const dirSource = await (await post(`${base}/api/execute`, {
        operation: 'copy', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: src, destRelativePath: 'cartella.txt' }],
      })).json();
      assert.equal(dirSource.errorCount, 1);
      assert.equal(fs.existsSync(path.join(dst, 'cartella.txt')), false);
    });

    await test('sovrascrivere non rimpiazza una cartella omonima', async () => {
      const folder = path.join(dst, 'cartella');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'dentro.txt'), 'dentro');

      const run = await (await post(`${base}/api/execute`, {
        operation: 'copy', conflictResolution: 'overwrite', destFolder: dst,
        items: [{ sourceFullPath: path.join(src, 'root.txt'), destRelativePath: 'cartella' }],
      })).json();
      assert.equal(run.errorCount, 1);
      assert.equal(fs.readFileSync(path.join(folder, 'dentro.txt'), 'utf8'), 'dentro');
    });

    await test('registro: copia annullabile elimina solo la copia', async () => {
      const copySrc = path.join(src, 'copia.txt');
      fs.writeFileSync(copySrc, 'copia');
      const id = 'test-copy-undo';
      const run = await (await post(`${base}/api/execute`, {
        executionId: id, operation: 'copy', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: copySrc, destRelativePath: 'copia.txt' }],
      })).json();
      assert.equal(run.successCount, 1, JSON.stringify(run.results));

      const history = await (await fetch(`${base}/api/history`)).json();
      const entry = history.executions.find((e: { id: string }) => e.id === id);
      assert.ok(entry, 'esecuzione non registrata');
      assert.equal(entry.fileCount, 1);
      assert.equal(entry.undone, false);

      const undo = await (await post(`${base}/api/undo`, { executionId: id })).json();
      assert.equal(undo.errorCount, 0, JSON.stringify(undo.results));
      assert.equal(undo.removedCount, 1);
      assert.equal(fs.existsSync(path.join(dst, 'copia.txt')), false);
      assert.equal(fs.readFileSync(copySrc, 'utf8'), 'copia');

      const after = await (await fetch(`${base}/api/history`)).json();
      assert.equal(after.executions.find((e: { id: string }) => e.id === id).undone, true);
    });

    await test('registro: annullare uno spostamento riporta il file in origine', async () => {
      const moveSrc = path.join(src, 'sposta.txt');
      fs.writeFileSync(moveSrc, 'sposta');
      const id = 'test-move-undo';
      const run = await (await post(`${base}/api/execute`, {
        executionId: id, operation: 'move', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: moveSrc, destRelativePath: 'sposta.txt' }],
      })).json();
      assert.equal(run.successCount, 1, JSON.stringify(run.results));
      assert.equal(fs.existsSync(moveSrc), false);
      assert.equal(fs.existsSync(path.join(dst, 'sposta.txt')), true);

      const undo = await (await post(`${base}/api/undo`, { executionId: id })).json();
      assert.equal(undo.errorCount, 0, JSON.stringify(undo.results));
      assert.equal(undo.restoredCount, 1);
      assert.equal(fs.readFileSync(moveSrc, 'utf8'), 'sposta');
      assert.equal(fs.existsSync(path.join(dst, 'sposta.txt')), false);
    });

    await test('registro: una copia modificata non viene eliminata', async () => {
      const modSrc = path.join(src, 'mod.txt');
      fs.writeFileSync(modSrc, 'aaaa');
      const id = 'test-copy-modified';
      const run = await (await post(`${base}/api/execute`, {
        executionId: id, operation: 'copy', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: modSrc, destRelativePath: 'mod.txt' }],
      })).json();
      assert.equal(run.successCount, 1, JSON.stringify(run.results));
      fs.writeFileSync(path.join(dst, 'mod.txt'), 'bbbbbbbb');

      const undo = await (await post(`${base}/api/undo`, { executionId: id })).json();
      assert.equal(undo.errorCount, 0, JSON.stringify(undo.results));
      assert.equal(undo.skippedCount, 1);
      assert.equal(fs.existsSync(path.join(dst, 'mod.txt')), true);
    });

    await test('registro: rifiuta id diverso dall\'ultima operazione', async () => {
      const idleSrc = path.join(src, 'resta.txt');
      fs.writeFileSync(idleSrc, 'resta');
      const run = await (await post(`${base}/api/execute`, {
        executionId: 'test-latest', operation: 'copy', conflictResolution: 'rename', destFolder: dst,
        items: [{ sourceFullPath: idleSrc, destRelativePath: 'resta.txt' }],
      })).json();
      assert.equal(run.successCount, 1, JSON.stringify(run.results));

      const stale = await post(`${base}/api/undo`, { executionId: 'test-copy-undo' });
      assert.equal(stale.status, 409);
    });

    await test('sovrascrittura: file precedente salvato e ripristinabile', async () => {
      const destFile = path.join(dst, 'old.txt');
      fs.writeFileSync(destFile, 'old');
      const newFile = path.join(src, 'new.txt');
      fs.writeFileSync(newFile, 'new');
      const id = 'test-backup';

      const run = await (await post(`${base}/api/execute`, {
        executionId: id, operation: 'copy', conflictResolution: 'overwrite', destFolder: dst,
        items: [{ sourceFullPath: newFile, destRelativePath: 'old.txt' }],
      })).json();
      assert.equal(run.successCount, 1, JSON.stringify(run.results));
      assert.equal(fs.readFileSync(destFile, 'utf8'), 'new');

      const backup = path.join(dst, '.filemover-backup', id, 'old.txt');
      assert.equal(fs.readFileSync(backup, 'utf8'), 'old');

      const undo = await (await post(`${base}/api/undo`, { executionId: id })).json();
      assert.equal(undo.errorCount, 0, JSON.stringify(undo.results));
      assert.equal(undo.restoredCount, 1);
      assert.equal(fs.readFileSync(destFile, 'utf8'), 'old');
      assert.equal(fs.existsSync(backup), false);
      // La cartella di backup svuotata dal ripristino viene rimossa.
      assert.equal(fs.existsSync(path.join(dst, '.filemover-backup', id)), false);
    });

    fs.rmSync(tmp, { recursive: true, force: true });
  } finally {
    server.kill('SIGKILL');
  }
}

async function startTestServer(port: number) {
  const proc = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), FILEMOVER_HISTORY_FILE: historyFile },
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', (d) => (output += d));
  proc.stderr.on('data', (d) => (output += d));
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/status`)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return { proc, ready, output: () => output };
}

/** Il registro deve sopravvivere alla chiusura del processo del server. */
async function persistenceTests() {
  const firstPort = 41000 + Math.floor(Math.random() * 400);
  const secondPort = firstPort + 500;
  const firstBase = `http://127.0.0.1:${firstPort}`;
  const secondBase = `http://127.0.0.1:${secondPort}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-persist-'));
  const src = path.join(tmp, 'src');
  const dst = path.join(tmp, 'dst');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'persist.txt'), 'persist');

  let first: Awaited<ReturnType<typeof startTestServer>> | null = null;
  try {
    first = await startTestServer(firstPort);
    await test('registro: voce salvata su disco', async () => {
      assert.equal(first!.ready, true, first!.output().trim());
      const run = await (await fetch(`${firstBase}/api/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          executionId: 'test-persist', operation: 'copy', conflictResolution: 'rename',
          destFolder: dst,
          items: [{ sourceFullPath: path.join(src, 'persist.txt'), destRelativePath: 'persist.txt' }],
        }),
      })).json();
      assert.equal(run.successCount, 1, JSON.stringify(run.results));
      assert.equal(fs.existsSync(historyFile), true);
    });
  } finally {
    first?.proc.kill('SIGKILL');
  }

  const second = await startTestServer(secondPort);
  try {
    await test('registro: disponibile dopo il riavvio e annullabile', async () => {
      assert.equal(second.ready, true, second.output().trim());
      const history = await (await fetch(`${secondBase}/api/history`)).json();
      assert.ok(
        history.executions.find((e: { id: string }) => e.id === 'test-persist'),
        'voce non trovata dopo il riavvio'
      );
      const undo = await (await fetch(`${secondBase}/api/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ executionId: 'test-persist' }),
      })).json();
      assert.equal(undo.errorCount, 0, JSON.stringify(undo.results));
      assert.equal(fs.existsSync(path.join(dst, 'persist.txt')), false);
    });
  } finally {
    second.proc.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

await clientTests();
await generatedScriptTests();
await serverTests();
await persistenceTests();
fs.rmSync(historyFile, { force: true });
console.log(`\n${passed}/${passed + failed} test superati`);
process.exit(failed ? 1 : 0);
