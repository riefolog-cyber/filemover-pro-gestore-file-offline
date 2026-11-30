/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Verifica dei generatori di script (.ps1 / .sh / .bat): escaping dei nomi
 * difficili e, dove il sistema lo permette, esecuzione reale dello script
 * generato. Una sola riga sbagliata qui significa file spostati o rinominati
 * in modo sbagliato, senza possibilità di tornare indietro.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  generateBashScript,
  generateBatchScript,
  generatePowerShellScript,
} from '../src/utils/fileSystem';
import type { DestinationSettings, FileItem } from '../src/types/fileMover';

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

/** Nome ostile ma valido su Windows: accenti, spazi, parentesi, $, #, [ ] e apici. */
const HARD_NAME = "Città (1) $test #1 [x] 'apici'.pdf";
/** Il caso che rompeva il batch: la percentuale veniva riespansa da cmd.exe. */
const PERCENT_NAME = 'sconto 100% Città (1).pdf';

function item(relativePath: string, destination: string, name = relativePath): FileItem {
  return {
    id: 'x',
    name,
    extension: path.extname(name),
    relativePath,
    size: 3,
    depth: 0,
    lastModified: Date.now(),
    calculatedDestination: destination,
    calculatedFilename: path.basename(destination),
    selectedForAction: true,
    matchesFilter: true,
    matchedRules: [],
    unmatchedRules: [],
  } as FileItem;
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fm-script-'));
}

/** Genera lo script, lo salva e lo esegue davvero nella cartella temporanea. */
function runScript(
  kind: 'ps' | 'bat' | 'sh',
  name: string,
  mode: DestinationSettings['conflictResolution'] = 'rename',
  /** Contenuto del file già presente in destinazione (per skip/overwrite/rename). */
  existing?: string
): { destFiles: string[]; destContents: string[]; sourceStillThere: boolean; output: string } {
  const root = tempDir();
  const src = path.join(root, 'origine');
  const dest = path.join(root, 'destinazione');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(dest, { recursive: true });
  const original = path.join(src, name);
  fs.writeFileSync(original, 'contenuto di prova');
  if (existing !== undefined) fs.writeFileSync(path.join(dest, name), existing);

  const plan = { ...settings, conflictResolution: mode };
  const destination = path.join(dest, name);
  const file = item(name, destination, name);
  const script =
    kind === 'ps'
      ? generatePowerShellScript([file], src, plan)
      : kind === 'bat'
        ? generateBatchScript([file], src, plan)
        : generateBashScript([file], src, plan);

  const extension = kind === 'ps' ? 'ps1' : kind === 'bat' ? 'bat' : 'sh';
  const scriptPath = path.join(root, `sposta.${extension}`);
  fs.writeFileSync(scriptPath, script, 'utf8');

  const run =
    kind === 'ps'
      ? spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
          encoding: 'utf8',
          timeout: 120000,
        })
      : kind === 'bat'
        ? spawnSync('cmd.exe', ['/c', scriptPath], { encoding: 'utf8', input: '', timeout: 120000 })
        : spawnSync('bash', [scriptPath], { encoding: 'utf8', timeout: 120000 });

  const destFiles = fs.existsSync(dest) ? fs.readdirSync(dest).sort() : [];
  return {
    destFiles,
    destContents: destFiles.map((name) => fs.readFileSync(path.join(dest, name), 'utf8')),
    sourceStillThere: fs.existsSync(original),
    output: `${run.stdout || ''}${run.stderr || ''}`,
  };
}

function hasPowerShell(): boolean {
  return process.platform === 'win32' && spawnSync('where.exe', ['powershell.exe']).status === 0;
}

function hasBash(): boolean {
  const probe = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' });
  return probe.status === 0 && !!probe.stdout.trim();
}

async function generatorTests() {
  await test('PowerShell: BOM UTF-8 (Windows PowerShell 5.1 non legge UTF-8 senza)', () => {
    const script = generatePowerShellScript([item('a.pdf', 'Dest/a.pdf')], 'Origine', settings);
    assert.equal(script.charCodeAt(0), 0xfeff, 'lo script deve iniziare con il BOM');
  });

  await test('PowerShell: dollari e backtick nei nomi restano letterali', () => {
    const script = generatePowerShellScript([item(HARD_NAME, `Dest/${HARD_NAME}`)], 'Origine', settings);
    assert.ok(script.includes('`\$test'), 'un $ non escapato verrebbe espanso da PowerShell');
    assert.ok(script.includes('Città (1)'), 'gli accenti devono restare intatti');
  });

  await test('Bash: nomi difficili protetti e "--" davanti ai percorsi', () => {
    const script = generateBashScript([item(HARD_NAME, `Dest/${HARD_NAME}`)], 'Origine', settings);
    assert.ok(script.includes('mv -f -- "'), 'senza -- un nome che inizia con - sarebbe letto come opzione');
    assert.ok(script.includes('mkdir -p -- "'));
    assert.ok(script.includes('\\$test'), 'un $ non protetto verrebbe espanso dalla shell');
  });

  await test('Batch: le percentuali vengono raddoppiate e non passate a CALL', () => {
    const script = generateBatchScript([item(PERCENT_NAME, `Dest/${PERCENT_NAME}`)], 'Origine', settings);
    assert.ok(script.includes('100%%.pdf') || script.includes('100%% '), 'una sola % verrebbe mangiata da cmd.exe');
    assert.ok(
      !script.includes('call :FM_RESOLVE "%'),
      'gli argomenti di CALL vengono riespansi: il percorso passa da FM_PATH'
    );
  });
}

async function powershellTests() {
  if (!hasPowerShell()) return;

  await test('PowerShell: sposta davvero un file con accenti, spazi e simboli', () => {
    const result = runScript('ps', HARD_NAME);
    assert.deepEqual(result.destFiles, [HARD_NAME], `destinazione inattesa. Uscita:\n${result.output}`);
    assert.equal(result.sourceStillThere, false, 'l\'originale doveva essere rimosso');
  });

  await test('PowerShell: "skip" lascia tutto fermo, "overwrite" sostituisce', () => {
    const skipped = runScript('ps', HARD_NAME, 'skip', 'vecchio');
    assert.deepEqual(skipped.destFiles, [HARD_NAME], 'con skip non deve nascere nulla di nuovo');
    assert.deepEqual(skipped.destContents, ['vecchio'], 'il file esistente non va toccato');
    assert.equal(skipped.sourceStillThere, true, 'con skip l\'originale deve restare');

    const overwritten = runScript('ps', HARD_NAME, 'overwrite', 'vecchio');
    assert.deepEqual(overwritten.destFiles, [HARD_NAME]);
    assert.deepEqual(overwritten.destContents, ['contenuto di prova']);
    assert.equal(overwritten.sourceStillThere, false);
  });
}

async function batchTests() {
  if (process.platform !== 'win32') return;

  await test('Batch: sposta davvero un file con % e accenti nel nome', () => {
    const result = runScript('bat', PERCENT_NAME);
    assert.deepEqual(result.destFiles, [PERCENT_NAME], `destinazione inattesa. Uscita:\n${result.output}`);
    assert.equal(result.sourceStillThere, false, 'l\'originale doveva essere rimosso');
  });

  await test('Batch: con "skip" il file già presente resta intatto', () => {
    const result = runScript('bat', PERCENT_NAME, 'skip', 'vecchio');
    assert.deepEqual(result.destFiles, [PERCENT_NAME]);
    assert.deepEqual(result.destContents, ['vecchio']);
    assert.equal(result.sourceStillThere, true);
  });
}

async function bashTests() {
  if (!hasBash()) return;

  await test('Bash: sposta davvero un file con spazi, $ e trattino iniziale', () => {
    // Un nome che inizia con "-" è il caso che senza "--" diventa un'opzione.
    const name = "-rf $weird 'x'.txt";
    const result = runScript('sh', name);
    assert.deepEqual(result.destFiles, [name], `destinazione inattesa. Uscita:\n${result.output}`);
    assert.equal(result.sourceStillThere, false, 'l\'originale doveva essere rimosso');
  });

  await test('Bash: con un omonimo il file viene rinominato, non sovrascritto', () => {
    const result = runScript('sh', '100% nota.pdf', 'rename', 'vecchio');
    assert.deepEqual(result.destFiles, ['100% nota (1).pdf', '100% nota.pdf']);
    assert.deepEqual(result.destContents, ['contenuto di prova', 'vecchio']);
    assert.equal(result.sourceStillThere, false);
  });
}

(async () => {
  await generatorTests();
  await powershellTests();
  await batchTests();
  await bashTests();
  console.log(`\n${passed}/${passed + failed} test script superati`);
  if (failed > 0) process.exit(1);
})();
