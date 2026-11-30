/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import JSZip from 'jszip';
import {
  ConflictResolution,
  DestinationSettings,
  FileItem,
  FilterCriteria,
  FilterSizeUnit,
} from '../types/fileMover';

/** Un file pianificato è eseguibile solo se conforme, selezionato e non saltato. */
export function isActionableFile(file: FileItem): boolean {
  return file.matchesFilter && file.selectedForAction && !file.willSkip;
}

export function formatBytes(bytes: number, decimals = 1): string {
  if (bytes === 0) return '0 B';
  if (!bytes || isNaN(bytes)) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const idx = Math.min(i, sizes.length - 1);
  return `${parseFloat((bytes / Math.pow(k, idx)).toFixed(dm))} ${sizes[idx]}`;
}

export function formatDate(timestamp: number): string {
  if (!timestamp || isNaN(timestamp)) return '-';
  const d = new Date(timestamp);
  if (isNaN(d.getTime())) return '-';
  return d.toLocaleDateString('it-IT', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function bytesFromUnit(value: number, unit: FilterSizeUnit): number {
  if (isNaN(value) || value < 0) return 0;
  switch (unit) {
    case 'B':
      return value;
    case 'KB':
      return value * 1024;
    case 'MB':
      return value * 1024 * 1024;
    case 'GB':
      return value * 1024 * 1024 * 1024;
    default:
      return value;
  }
}

/**
 * Normalizes an extension (e.g., ".PDF" -> "pdf", "jpg" -> "jpg")
 */
export function normalizeExtension(ext: string): string {
  return ext.replace(/^\.+/, '').toLowerCase().trim();
}

/**
 * Extracts the file extension (with dot, lowercased) from a file name
 */
export function getFileExtension(name: string): string {
  const lastDot = name.lastIndexOf('.');
  if (lastDot <= 0) return '';
  return name.slice(lastDot).toLowerCase();
}

/**
 * Evaluates whether a file item satisfies all configured criteria
 */
export function evaluateFileFilter(
  file: {
    name: string;
    extension: string;
    size: number;
    lastModified: number;
    relativePath: string;
    depth: number;
  },
  criteria: FilterCriteria
): { matches: boolean; matched: string[]; unmatched: string[] } {
  const matched: string[] = [];
  const unmatched: string[] = [];

  // 1. Sottocartelle & Profondità
  if (!criteria.includeSubfolders && file.depth > 0) {
    unmatched.push('Escluso: in sottocartella (inclusione disattivata)');
    return { matches: false, matched, unmatched };
  }

  if (criteria.maxDepth > 0 && file.depth > criteria.maxDepth) {
    unmatched.push(`Escluso: profondità (${file.depth}) > limite (${criteria.maxDepth})`);
    return { matches: false, matched, unmatched };
  }

  if (criteria.ignoreHiddenFiles) {
    const normalizedRel = file.relativePath.replace(/\\/g, '/');
    const segments = normalizedRel.split('/');
    const isHidden = segments.some(
      (s) =>
        s.startsWith('.') ||
        s === 'node_modules' ||
        s === 'Thumbs.db' ||
        s === 'desktop.ini' ||
        s.toLowerCase() === '$recycle.bin'
    );
    if (isHidden) {
      unmatched.push('Escluso: file o cartella nascosta/di sistema');
      return { matches: false, matched, unmatched };
    }
  }

  // 2. Estensioni
  const fileExtNorm = normalizeExtension(file.extension);
  const activeExtensions = new Set<string>();

  criteria.extensionList.forEach((e) => {
    const norm = normalizeExtension(e);
    if (norm) activeExtensions.add(norm);
  });

  if (criteria.customExtensions.trim()) {
    criteria.customExtensions
      .split(/[,;\s]+/)
      .map((e) => normalizeExtension(e))
      .filter(Boolean)
      .forEach((e) => activeExtensions.add(e));
  }

  if (criteria.extensionMode === 'include') {
    if (activeExtensions.size > 0) {
      if (activeExtensions.has(fileExtNorm)) {
        matched.push(`Estensione '.${fileExtNorm || 'senza-estensione'}' inclusa`);
      } else {
        unmatched.push(`Estensione '.${fileExtNorm || 'senza-estensione'}' non presente nella lista`);
      }
    }
  } else if (criteria.extensionMode === 'exclude') {
    if (activeExtensions.has(fileExtNorm)) {
      unmatched.push(`Estensione '.${fileExtNorm || 'senza-estensione'}' esclusa`);
    } else {
      matched.push(`Estensione '.${fileExtNorm || 'senza-estensione'}' non esclusa`);
    }
  } else {
    matched.push('Tutte le estensioni accettate');
  }

  // 3. Criterio Nome File
  const pattern = criteria.namePattern.trim();
  if (criteria.nameMode !== 'any' && pattern) {
    const targetName = criteria.nameCaseSensitive ? file.name : file.name.toLowerCase();
    const query = criteria.nameCaseSensitive ? pattern : pattern.toLowerCase();

    // Support match against base name (without extension) as well
    const dotIdx = targetName.lastIndexOf('.');
    const baseName = dotIdx > 0 ? targetName.substring(0, dotIdx) : targetName;

    switch (criteria.nameMode) {
      case 'contains':
        if (targetName.includes(query) || baseName.includes(query)) {
          matched.push(`Nome contiene '${pattern}'`);
        } else {
          unmatched.push(`Nome non contiene '${pattern}'`);
        }
        break;
      case 'starts_with':
        if (targetName.startsWith(query) || baseName.startsWith(query)) {
          matched.push(`Nome inizia con '${pattern}'`);
        } else {
          unmatched.push(`Nome non inizia con '${pattern}'`);
        }
        break;
      case 'ends_with':
        // Check both full filename (e.g. '.pdf') and base filename without extension
        if (targetName.endsWith(query) || baseName.endsWith(query)) {
          matched.push(`Nome termina con '${pattern}'`);
        } else {
          unmatched.push(`Nome non termina con '${pattern}'`);
        }
        break;
      case 'exact':
        if (targetName === query || baseName === query) {
          matched.push(`Nome corrisponde a '${pattern}'`);
        } else {
          unmatched.push(`Nome non corrisponde esattamente a '${pattern}'`);
        }
        break;
      case 'regex':
        try {
          const re = new RegExp(pattern, criteria.nameCaseSensitive ? '' : 'i');
          if (re.test(file.name)) {
            matched.push(`Nome rispetta regex /${pattern}/`);
          } else {
            unmatched.push(`Nome non rispetta regex /${pattern}/`);
          }
        } catch {
          unmatched.push('Sintassi Regex non valida');
        }
        break;
    }
  }

  // 4. Criterio Dimensione File
  if (criteria.sizeMode === 'greater_than') {
    const minBytes = bytesFromUnit(criteria.minSizeValue, criteria.minSizeUnit);
    if (file.size >= minBytes) {
      matched.push(`Dimensione (${formatBytes(file.size)}) ≥ ${criteria.minSizeValue} ${criteria.minSizeUnit}`);
    } else {
      unmatched.push(`Dimensione (${formatBytes(file.size)}) < ${criteria.minSizeValue} ${criteria.minSizeUnit}`);
    }
  } else if (criteria.sizeMode === 'less_than') {
    const maxBytes = bytesFromUnit(criteria.maxSizeValue, criteria.maxSizeUnit);
    if (file.size <= maxBytes) {
      matched.push(`Dimensione (${formatBytes(file.size)}) ≤ ${criteria.maxSizeValue} ${criteria.maxSizeUnit}`);
    } else {
      unmatched.push(`Dimensione (${formatBytes(file.size)}) > ${criteria.maxSizeValue} ${criteria.maxSizeUnit}`);
    }
  } else if (criteria.sizeMode === 'between') {
    let minBytes = bytesFromUnit(criteria.minSizeValue, criteria.minSizeUnit);
    let maxBytes = bytesFromUnit(criteria.maxSizeValue, criteria.maxSizeUnit);
    if (minBytes > maxBytes) {
      const temp = minBytes;
      minBytes = maxBytes;
      maxBytes = temp;
    }
    if (file.size >= minBytes && file.size <= maxBytes) {
      matched.push(`Dimensione (${formatBytes(file.size)}) compresa tra ${formatBytes(minBytes)} e ${formatBytes(maxBytes)}`);
    } else {
      unmatched.push(`Dimensione (${formatBytes(file.size)}) fuori dall'intervallo richiesto`);
    }
  }

  // 5. Criterio Data di Modifica
  if (criteria.dateMode === 'last_days') {
    const validDays = Math.max(1, criteria.dateDays || 1);
    const daysMs = validDays * 24 * 60 * 60 * 1000;
    const threshold = Date.now() - daysMs;
    if (file.lastModified >= threshold) {
      matched.push(`Modificato negli ultimi ${validDays} giorni`);
    } else {
      unmatched.push(`Modificato oltre ${validDays} giorni fa`);
    }
  } else if (criteria.dateMode === 'after' && criteria.dateFrom) {
    const fromTime = new Date(`${criteria.dateFrom}T00:00:00`).getTime();
    if (!isNaN(fromTime)) {
      if (file.lastModified >= fromTime) {
        matched.push(`Modificato dal ${criteria.dateFrom}`);
      } else {
        unmatched.push(`Modificato prima del ${criteria.dateFrom}`);
      }
    }
  } else if (criteria.dateMode === 'before' && criteria.dateTo) {
    const toTime = new Date(`${criteria.dateTo}T23:59:59`).getTime();
    if (!isNaN(toTime)) {
      if (file.lastModified <= toTime) {
        matched.push(`Modificato fino al ${criteria.dateTo}`);
      } else {
        unmatched.push(`Modificato dopo il ${criteria.dateTo}`);
      }
    }
  } else if (criteria.dateMode === 'between') {
    const fromTime = criteria.dateFrom ? new Date(`${criteria.dateFrom}T00:00:00`).getTime() : 0;
    const toTime = criteria.dateTo ? new Date(`${criteria.dateTo}T23:59:59`).getTime() : Infinity;

    let validFrom = isNaN(fromTime) ? 0 : fromTime;
    let validTo = isNaN(toTime) ? Infinity : toTime;

    if (validFrom > validTo && validTo !== Infinity) {
      const t = validFrom;
      validFrom = validTo;
      validTo = t;
    }

    if (file.lastModified >= validFrom && file.lastModified <= validTo) {
      matched.push(`Modificato nell'intervallo specificato`);
    } else {
      unmatched.push(`Modificato fuori dall'intervallo specificato`);
    }
  }

  const isMatch = unmatched.length === 0;
  return { matches: isMatch, matched, unmatched };
}

/**
 * Percorso relativo "di base" di un file nella destinazione, prima di qualsiasi
 * risoluzione di conflitto. È la chiave stabile usata dal preflight: se il nome
 * finale diventa "file (1).pdf", dobbiamo comunque ricordarci che "file.pdf"
 * era già occupato sul disco.
 */
export function calculateBaseDestination(
  file: {
    name: string;
    extension: string;
    relativePath: string;
    lastModified: number;
  },
  destFolderName: string,
  settings: DestinationSettings
): { relativePath: string; destinationPath: string; fileName: string } {
  const cleanDest = (destFolderName || 'Destinazione').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const cleanName = file.name;
  let subfolder = '';

  const normalizedRel = file.relativePath.replace(/\\/g, '/');

  switch (settings.strategy) {
    case 'preserve_structure': {
      const parts = normalizedRel.split('/');
      parts.pop(); // remove file name
      subfolder = parts.join('/');
      break;
    }
    case 'flatten': {
      subfolder = '';
      break;
    }
    case 'organize_by_extension': {
      const ext = normalizeExtension(file.extension);
      subfolder = ext ? ext.toUpperCase() : 'SENZA_ESTENSIONE';
      break;
    }
    case 'organize_by_date': {
      const d = new Date(file.lastModified || Date.now());
      const year = isNaN(d.getFullYear()) ? new Date().getFullYear() : d.getFullYear();
      const month = String(isNaN(d.getMonth()) ? 1 : d.getMonth() + 1).padStart(2, '0');
      subfolder = `${year}/${month}`;
      break;
    }
    case 'custom_subfolder': {
      subfolder = settings.customSubfolderName.trim().replace(/^\/+|\/+$/g, '') || 'File_Spostati';
      break;
    }
  }

  const relativePath = subfolder ? `${subfolder}/${cleanName}` : cleanName;
  return {
    relativePath,
    destinationPath: `${cleanDest}/${relativePath}`,
    fileName: cleanName,
  };
}

/**
 * Calculates the exact destination path based on organization strategy and checks for collisions.
 * `existingPaths` contains relative paths (lowercased) already occupied — both on disk
 * (from preflight) and by earlier files in the same operation.
 */
export function calculateDestination(
  file: {
    name: string;
    extension: string;
    relativePath: string;
    lastModified: number;
  },
  destFolderName: string,
  settings: DestinationSettings,
  existingPaths: Set<string>
): { destinationPath: string; fileName: string; hasConflict: boolean; willSkip: boolean } {
  const cleanDest = (destFolderName || 'Destinazione').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const base = calculateBaseDestination(file, destFolderName, settings);

  let relativePath = base.relativePath;
  let finalFileName = base.fileName;
  const hasConflict = existingPaths.has(relativePath.toLowerCase());
  let willSkip = false;

  if (hasConflict) {
    if (settings.conflictResolution === 'rename') {
      const dotIndex = base.fileName.lastIndexOf('.');
      const baseName = dotIndex > 0 ? base.fileName.substring(0, dotIndex) : base.fileName;
      const ext = dotIndex > 0 ? base.fileName.substring(dotIndex) : '';

      let counter = 1;
      while (existingPaths.has(`${baseName} (${counter})${ext}`.toLowerCase())) {
        counter++;
      }
      finalFileName = `${baseName} (${counter})${ext}`;
      const subfolder = relativePath.includes('/')
        ? relativePath.substring(0, relativePath.lastIndexOf('/'))
        : '';
      relativePath = subfolder ? `${subfolder}/${finalFileName}` : finalFileName;
    } else if (settings.conflictResolution === 'skip') {
      willSkip = true;
    }
  }

  if (!willSkip) {
    existingPaths.add(relativePath.toLowerCase());
  }

  return {
    destinationPath: `${cleanDest}/${relativePath}`,
    fileName: finalFileName,
    hasConflict,
    willSkip,
  };
}

/**
 * Path da verificare in preflight: nomi base più alcuni candidati "(n)".
 * Serve perché l'anteprima deve mostrare il nome FINALE: se "A.pdf" e
 * "A (1).pdf" esistono già, il server sceglierà "A (2).pdf" e l'anteprima
 * deve sapere anche che "(1)" era occupato.
 */
export function plannedPreflightPaths(
  baseRelativePaths: string[],
  conflictResolution: ConflictResolution,
  maxPaths = 20000,
  renameCandidates = 5
): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const key = p.toLowerCase();
    if (seen.has(key) || paths.length >= maxPaths) return;
    seen.add(key);
    paths.push(p);
  };

  for (const p of baseRelativePaths) add(p);
  if (conflictResolution !== 'rename') return paths;

  for (const p of baseRelativePaths) {
    const slash = p.lastIndexOf('/');
    const dir = slash >= 0 ? p.slice(0, slash + 1) : '';
    const name = slash >= 0 ? p.slice(slash + 1) : p;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let n = 1; n <= renameCandidates; n++) {
      add(`${dir}${base} (${n})${ext}`);
    }
    if (paths.length >= maxPaths) break;
  }
  return paths;
}

/**
 * Traverses a FileSystemDirectoryHandle recursively to build FileItem list
 */
export async function scanNativeDirectory(
  dirHandle: FileSystemDirectoryHandle,
  pathPrefix = '',
  depth = 0
): Promise<FileItem[]> {
  const results: FileItem[] = [];

  for await (const entry of dirHandle.values()) {
    const relativePath = pathPrefix ? `${pathPrefix}/${entry.name}` : entry.name;

    if (entry.kind === 'file') {
      const fileHandle = entry as FileSystemFileHandle;
      try {
        const file = await fileHandle.getFile();
        results.push({
          id: `native_${Math.random().toString(36).substring(2, 9)}_${entry.name}`,
          name: entry.name,
          extension: getFileExtension(entry.name),
          size: file.size,
          lastModified: file.lastModified,
          relativePath,
          depth,
          handle: fileHandle,
          fileBlob: file,
          calculatedDestination: '',
          calculatedFilename: entry.name,
          selectedForAction: true,
          matchesFilter: true,
          matchedRules: [],
          unmatchedRules: [],
          status: 'pending',
        });
      } catch (err) {
        console.warn(`Impossibile leggere i metadati del file ${entry.name}:`, err);
      }
    } else if (entry.kind === 'directory') {
      const subDirHandle = entry as FileSystemDirectoryHandle;
      const subResults = await scanNativeDirectory(subDirHandle, relativePath, depth + 1);
      results.push(...subResults);
    }
  }

  return results;
}

/**
 * Parses FileList from standard <input type="file" webkitdirectory />
 */
export function parseWebkitFileList(files: FileList): FileItem[] {
  const results: FileItem[] = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const rel = (file.webkitRelativePath || file.name).replace(/\\/g, '/');
    const parts = rel.split('/');
    const relativePath = parts.length > 1 ? parts.slice(1).join('/') : file.name;
    const depth = parts.length > 1 ? parts.length - 2 : 0;

    results.push({
      id: `webkit_${i}_${file.name}`,
      name: file.name,
      extension: getFileExtension(file.name),
      size: file.size,
      lastModified: file.lastModified,
      relativePath,
      depth,
      fileBlob: file,
      calculatedDestination: '',
      calculatedFilename: file.name,
      selectedForAction: true,
      matchesFilter: true,
      matchedRules: [],
      unmatchedRules: [],
      status: 'pending',
    });
  }

  return results;
}

/**
 * Helpers condivisi dai generatori di script (PowerShell / Bash / Batch):
 * normalizzano i percorsi calcolati ed estraggono la cartella di destinazione.
 */
function normalizeToPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function toWinPath(p: string): string {
  return normalizeToPosix(p).replace(/\//g, '\\');
}

function getScriptDestDir(calculatedDestination: string): string {
  const normalized = normalizeToPosix(calculatedDestination);
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash > 0 ? normalized.substring(0, lastSlash) : normalized;
}

/**
 * I nomi file finiscono dentro stringhe quotate negli script generati:
 * senza escape un "$" o un backtick verrebbe interpretato dalla shell.
 */

/** PowerShell: dentro i doppi apici il backtick e' il carattere di escape */
function psQuote(value: string): string {
  return value.replace(/[`$"]/g, (ch) => `\`${ch}`);
}

/** Bash: dentro "..." vanno protetti \\ " $ e backtick */
function shQuote(value: string): string {
  return value.replace(/[\\"$`]/g, (ch) => `\\${ch}`);
}

/** Batch: "%" apre una variabile, "%%" produce un %% letterale */
function batQuote(value: string): string {
  return value.replace(/%/g, '%%');
}

/**
 * Generates an executable PowerShell script for Windows users to run locally
 * Uses -LiteralPath to avoid regex wildcard issues with brackets [ ] in filenames
 */
export function generatePowerShellScript(
  files: FileItem[],
  sourceFolderName: string,
  settings: DestinationSettings
): string {
  const isMove = settings.operation === 'move';
  const verbCmd = isMove ? 'Move-Item' : 'Copy-Item';
  const conflictMode = settings.conflictResolution;

  const lines = [
    `# =================================================================`,
    `# FileMover Pro - Script di Esecuzione Locale PowerShell`,
    `# Operazione: ${isMove ? 'SPOSTAMENTO' : 'COPIA'}`,
    `# Conflitti: ${conflictMode}`,
    `# Totale file: ${files.length}`,
    `# Generato il: ${new Date().toLocaleString('it-IT')}`,
    `# Funziona 100% offline - Nessuna connessione a internet richiesta`,
    `# =================================================================`,
    `$ErrorActionPreference = "Continue"`,
    `$PSScriptRoot = Split-Path -Parent -Path $MyInvocation.MyCommand.Definition`,
    `Set-Location -Path $PSScriptRoot`,
    ``,
    `# Rispetta la strategia di conflitto scelta nell'anteprima`,
    `function Get-FreeTarget {`,
    `  param([string]$Path, [string]$Mode)`,
    `  if ($Mode -eq 'skip' -and (Test-Path -LiteralPath $Path)) { return $null }`,
    `  if ($Mode -eq 'overwrite' -or !(Test-Path -LiteralPath $Path)) { return $Path }`,
    `  $dir = Split-Path -Parent -Path $Path`,
    `  $leaf = Split-Path -Leaf -Path $Path`,
    `  $ext = [System.IO.Path]::GetExtension($leaf)`,
    `  $base = $leaf.Substring(0, $leaf.Length - $ext.Length)`,
    `  $n = 1`,
    `  while (Test-Path -LiteralPath (Join-Path $dir "$base ($n)$ext")) { $n++ }`,
    `  return (Join-Path $dir "$base ($n)$ext")`,
    `}`,
    ``,
    `Write-Host "Avvio operazione su ${files.length} file..." -ForegroundColor Cyan`,
    ``,
  ];

  files.forEach((file, index) => {
    const srcRelative = psQuote(toWinPath(file.relativePath));
    const destRelative = psQuote(toWinPath(file.calculatedDestination));
    const destDir = psQuote(toWinPath(getScriptDestDir(file.calculatedDestination)));
    const srcRoot = psQuote(sourceFolderName);
    const displayName = psQuote(file.name);

    lines.push(`# [${index + 1}/${files.length}] ${file.name.replace(/[\r\n]+/g, ' ')}`);
    lines.push(`$Src = if ([System.IO.Path]::IsPathRooted("${srcRoot}\\${srcRelative}")) { "${srcRoot}\\${srcRelative}" } else { Join-Path $PSScriptRoot "${srcRoot}\\${srcRelative}" }`);
    lines.push(`$TargetDir = if ([System.IO.Path]::IsPathRooted("${destDir}")) { "${destDir}" } else { Join-Path $PSScriptRoot "${destDir}" }`);
    lines.push(`$TargetFile = if ([System.IO.Path]::IsPathRooted("${destRelative}")) { "${destRelative}" } else { Join-Path $PSScriptRoot "${destRelative}" }`);
    lines.push(`if (!(Test-Path -LiteralPath $TargetDir)) { New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null }`);
    lines.push(`$Final = Get-FreeTarget -Path $TargetFile -Mode '${conflictMode}'`);
    lines.push(`if ($null -eq $Final) {`);
    lines.push(`    Write-Host "[SKIP] ${displayName} (già presente)" -ForegroundColor Yellow`);
    lines.push(`} elseif (Test-Path -LiteralPath $Src) {`);
    lines.push(`    ${verbCmd} -LiteralPath $Src -Destination $Final -Force`);
    lines.push(`    Write-Host "[OK] ${displayName} -> $Final" -ForegroundColor Green`);
    lines.push(`} else {`);
    lines.push(`    Write-Host "[AVVISO] File origine non trovato: $Src" -ForegroundColor Yellow`);
    lines.push(`}`);
    lines.push(``);
  });

  lines.push(`Write-Host "Operazione completata con successo!" -ForegroundColor Green`);
  // Windows PowerShell 5.1 (quello del doppio clic) legge i .ps1 senza BOM
  // come cp1252: "Città.pdf" diventerebbe "CittÃ .pdf" e il file non verrebbe
  // trovato. Il BOM è l'unico modo per imporre UTF-8.
  return '\uFEFF' + lines.join('\r\n');
}

/**
 * Generates an executable Bash script for macOS / Linux users
 */
export function generateBashScript(
  files: FileItem[],
  sourceFolderName: string,
  settings: DestinationSettings
): string {
  const isMove = settings.operation === 'move';
  const verbCmd = isMove ? 'mv -f' : 'cp -f';
  const conflictMode = settings.conflictResolution;

  const lines = [
    `#!/usr/bin/env bash`,
    `# =================================================================`,
    `# FileMover Pro - Script di Esecuzione Locale Bash (macOS / Linux)`,
    `# Operazione: ${isMove ? 'SPOSTAMENTO' : 'COPIA'}`,
    `# Conflitti: ${conflictMode}`,
    `# Totale file: ${files.length}`,
    `# Generato il: ${new Date().toLocaleString('it-IT')}`,
    `# =================================================================`,
    `set -e`,
    `SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"`,
    `cd "$SCRIPT_DIR"`,
    ``,
    `# Rispetta la strategia di conflitto scelta nell'anteprima`,
    `resolve_target() {`,
    `  local p="$1" mode="$2"`,
    `  if [ "$mode" = "skip" ] && [ -e "$p" ]; then printf ''; return; fi`,
    `  if [ "$mode" = "overwrite" ] || [ ! -e "$p" ]; then printf '%s' "$p"; return; fi`,
    `  local dir leaf ext base n=1`,
    `  dir=$(dirname "$p")`,
    `  leaf=$(basename "$p")`,
    `  case "$leaf" in`,
    `    *.*) ext=".\${leaf##*.}"; base="\${leaf%.*}";;`,
    `    *) ext=""; base="$leaf";;`,
    `  esac`,
    `  while [ -e "$dir/$base ($n)$ext" ]; do n=$((n + 1)); done`,
    `  printf '%s' "$dir/$base ($n)$ext"`,
    `}`,
    ``,
    `echo "Avvio operazione su ${files.length} file..."`,
    ``,
  ];

  files.forEach((file, index) => {
    const srcRelative = shQuote(normalizeToPosix(file.relativePath));
    const destRelative = shQuote(normalizeToPosix(file.calculatedDestination));
    const destDir = shQuote(getScriptDestDir(file.calculatedDestination));
    const srcRoot = shQuote(sourceFolderName);
    const displayName = shQuote(file.name);

    // Su macOS/Linux un nome file puo' contenere a capo: nel commento va appiattito
    lines.push(`# [${index + 1}/${files.length}] ${file.name.replace(/[\r\n]+/g, ' ')}`);
    lines.push(`mkdir -p -- "${destDir}"`);
    lines.push(`final=$(resolve_target "${destRelative}" "${conflictMode}")`);
    lines.push(`if [ -z "$final" ]; then`);
    lines.push(`  echo "[SKIP] ${displayName} (già presente)"`);
    lines.push(`elif [ -f "${srcRoot}/${srcRelative}" ]; then`);
    // "--": un percorso che inizia con "-" non deve diventare un'opzione.
    lines.push(`  ${verbCmd} -- "${srcRoot}/${srcRelative}" "$final"`);
    lines.push(`  echo "[OK] ${displayName} -> $final"`);
    lines.push(`elif [ -f "${srcRelative}" ]; then`);
    lines.push(`  ${verbCmd} -- "${srcRelative}" "$final"`);
    lines.push(`  echo "[OK] ${displayName} -> $final"`);
    lines.push(`else`);
    lines.push(`  echo "[AVVISO] File origine non trovato: ${srcRoot}/${srcRelative}"`);
    lines.push(`fi`);
    lines.push(``);
  });

  lines.push(`echo "Operazione completata con successo!"`);
  return lines.join('\n');
}

/**
 * Generates an executable Windows Batch (.bat) script
 */
export function generateBatchScript(
  files: FileItem[],
  sourceFolderName: string,
  settings: DestinationSettings
): string {
  const isMove = settings.operation === 'move';
  const verbCmd = isMove ? 'move /Y' : 'copy /Y';
  const conflictMode = settings.conflictResolution;

  const lines = [
    `@echo off`,
    `chcp 65001 > nul`,
    `REM =================================================================`,
    `REM FileMover Pro - Script Batch Windows (.bat)`,
    `REM Operazione: ${isMove ? 'SPOSTAMENTO' : 'COPIA'}`,
    `REM Conflitti: ${conflictMode}`,
    `REM Totale file: ${files.length}`,
    `REM =================================================================`,
    `cd /d "%~dp0"`,
    `echo Avvio operazione su ${files.length} file...`,
    `echo.`,
    `goto :FM_MAIN`,
    ``,
    `REM Rispetta la strategia di conflitto scelta nell'anteprima`,
    `REM Il percorso arriva in FM_PATH: passarlo come argomento a CALL`,
    `REM farebbe riespandere le percentuali ("100%%.pdf" diventerebbe "100.pdf").`,
    `:FM_RESOLVE`,
    `set "FM_RESULT="`,
    `if "%FM_MODE%"=="skip" if exist "%FM_PATH%" goto :eof`,
    `if "%FM_MODE%"=="overwrite" goto :FM_RESULT_SET`,
    `if not exist "%FM_PATH%" goto :FM_RESULT_SET`,
    `for %%F in ("%FM_PATH%") do set "FM_DIR=%%~dpF" & set "FM_BASE=%%~nF" & set "FM_EXT=%%~xF"`,
    `set /a FM_N=1`,
    `:FM_RENAME_LOOP`,
    `if exist "%FM_DIR%%FM_BASE% (%FM_N%)%FM_EXT%" goto :FM_RENAME_NEXT`,
    `set "FM_RESULT=%FM_DIR%%FM_BASE% (%FM_N%)%FM_EXT%"`,
    `goto :eof`,
    `:FM_RENAME_NEXT`,
    `set /a FM_N+=1`,
    `goto :FM_RENAME_LOOP`,
    `:FM_RESULT_SET`,
    `set "FM_RESULT=%FM_PATH%"`,
    `goto :eof`,
    ``,
    `:FM_MAIN`,
  ];

  files.forEach((file, index) => {
    const srcRelative = batQuote(toWinPath(file.relativePath));
    const destRelative = batQuote(toWinPath(file.calculatedDestination));
    const destDir = batQuote(toWinPath(getScriptDestDir(file.calculatedDestination)));
    const srcRoot = batQuote(sourceFolderName);
    const displayName = batQuote(file.name.replace(/[\r\n]+/g, ' '));

    lines.push(`REM [${index + 1}/${files.length}] ${file.name.replace(/[\r\n]+/g, ' ')}`);
    lines.push(`set "FM_SRC=${srcRoot}\\${srcRelative}"`);
    lines.push(`set "FM_TARGET=${destRelative}"`);
    lines.push(`set "FM_DESTDIR=${destDir}"`);
    lines.push(`if not exist "%FM_DESTDIR%" mkdir "%FM_DESTDIR%"`);
    lines.push(`set "FM_PATH=%FM_TARGET%"`);
    lines.push(`set "FM_MODE=${conflictMode}"`);
    lines.push(`call :FM_RESOLVE`);
    lines.push(`set "FM_FINAL=%FM_RESULT%"`);
    // Niente blocchi ( ... ) else ( ... ): un nome con parentesi come
    // "file (1).pdf" chiude il blocco in anticipo per il parser di cmd.exe.
    lines.push(`if not defined FM_FINAL goto :FM_SKIP_${index}`);
    lines.push(`if not exist "%FM_SRC%" goto :FM_MISS_${index}`);
    lines.push(`${verbCmd} "%FM_SRC%" "%FM_FINAL%"`);
    lines.push(`echo [OK] "${displayName}"`);
    lines.push(`goto :FM_DONE_${index}`);
    lines.push(`:FM_SKIP_${index}`);
    lines.push(`echo [SKIP] "${displayName}" (gia presente)`);
    lines.push(`goto :FM_DONE_${index}`);
    lines.push(`:FM_MISS_${index}`);
    lines.push(`echo [AVVISO] Non trovato: "%FM_SRC%"`);
    lines.push(`:FM_DONE_${index}`);
    lines.push(``);
  });

  lines.push(`echo.`);
  lines.push(`echo Operazione completata con successo!`);
  lines.push(`pause`);
  lines.push(`exit /b 0`);
  return lines.join('\r\n');
}

/** Oltre questa soglia un archivio ZIP non sta nella memoria di una pagina web. */
export const MAX_ZIP_ARCHIVE_BYTES = 1.5 * 1024 ** 3;

/**
 * Packages the selected files according to their calculated destinations into a downloadable ZIP archive
 */
export async function exportMovedZip(
  files: FileItem[],
  destFolderName: string,
  onProgress?: (percent: number, currentFile: string) => void
): Promise<Blob> {
  // L'archivio viene costruito interamente in memoria: oltre questa soglia la
  // scheda del browser va in errore senza spiegazioni, quindi meglio rifiutare.
  const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
  if (totalBytes > MAX_ZIP_ARCHIVE_BYTES) {
    throw new Error(
      `Selezione troppo grande per un archivio ZIP in memoria (${(totalBytes / 1024 ** 3).toFixed(1)} GB, limite ${MAX_ZIP_ARCHIVE_BYTES / 1024 ** 3} GB). Esporta i file in più gruppi.`
    );
  }

  const zip = new JSZip();
  const total = files.length;
  let added = 0;

  for (let i = 0; i < total; i++) {
    const file = files[i];
    if (onProgress) {
      onProgress(Math.round(((i + 1) / total) * 100), file.name);
    }

    // Senza il contenuto reale il file non va inserito: mai creare un archivio
    // con testo segnaposto al posto dei dati dell'utente.
    if (!file.fileBlob) {
      console.warn(`ZIP: contenuto non disponibile per "${file.name}", file saltato`);
      continue;
    }
    const fileData = file.fileBlob;

    // Path in zip should be relative to destination root
    let zipPath = normalizeToPosix(file.calculatedDestination);
    if (zipPath.startsWith(`${destFolderName}/`)) {
      zipPath = zipPath.substring(destFolderName.length + 1);
    }
    // Ensure leading slash is stripped
    zipPath = zipPath.replace(/^\/+/, '');
    if (!zipPath) {
      zipPath = file.name;
    }

    zip.file(zipPath, fileData);
    added++;
  }

  if (added === 0) {
    throw new Error("Nessun file con contenuto disponibile per l'archivio ZIP.");
  }

  return await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

/**
 * Helper to get or create a nested subfolder handle in File System Access API
 */
export async function getOrCreateDirectoryHandle(
  rootHandle: FileSystemDirectoryHandle,
  subPath: string
): Promise<FileSystemDirectoryHandle> {
  const clean = subPath.replace(/\\/g, '/');
  const parts = clean.split('/').filter(Boolean);
  let currentHandle = rootHandle;
  for (const part of parts) {
    currentHandle = await currentHandle.getDirectoryHandle(part, { create: true });
  }
  return currentHandle;
}

/**
 * Preflight per la modalità nativa: quali destinazioni pianificate esistono già
 * sul disco? Naviga gli handle senza creare cartelle (create: false).
 */
export async function findExistingNativeDestinations(
  rootHandle: FileSystemDirectoryHandle,
  relativePaths: string[]
): Promise<Set<string>> {
  const found = new Set<string>();
  // Un numero elevato di file può bloccare l'UI: il controllo resta best-effort.
  for (const rel of relativePaths.slice(0, 5000)) {
    const parts = normalizeToPosix(rel).split('/').filter(Boolean);
    const name = parts.pop();
    if (!name) continue;

    let current = rootHandle;
    let reachable = true;
    for (const part of parts) {
      try {
        current = await current.getDirectoryHandle(part, { create: false });
      } catch {
        reachable = false;
        break;
      }
    }
    if (!reachable) continue;
    try {
      await current.getFileHandle(name);
      found.add(rel.toLowerCase());
    } catch {
      // Non presente: nessun conflitto.
    }
  }
  return found;
}

/** Tetto ai tentativi di rinomina per omonimo (come sul server). */
export const MAX_NATIVE_RENAME_ATTEMPTS = 10000;

/** Sottocartella della destinazione in cui vengono salvate le versioni precedenti. */
export const NATIVE_BACKUP_DIR = '.filemover-backup';

/**
 * Resolves name conflicts against files already present on disk (File System Access API).
 * Returns the final file name to use, or null if the file must be skipped.
 */
export async function resolveNativeConflict(
  targetDir: FileSystemDirectoryHandle,
  fileName: string,
  conflictResolution: ConflictResolution
): Promise<string | null> {
  const exists = async (name: string): Promise<boolean> => {
    try {
      await targetDir.getFileHandle(name);
      return true;
    } catch {
      return false;
    }
  };

  if (!(await exists(fileName))) return fileName;

  if (conflictResolution === 'skip') return null;
  if (conflictResolution === 'overwrite') return fileName;

  // rename: append "(1)", "(2)"... until a free name is found
  const dotIndex = fileName.lastIndexOf('.');
  const baseName = dotIndex > 0 ? fileName.substring(0, dotIndex) : fileName;
  const ext = dotIndex > 0 ? fileName.substring(dotIndex) : '';
  let counter = 1;
  let candidate = `${baseName} (${counter})${ext}`;
  while (await exists(candidate)) {
    counter++;
    // Stesso limite del server: senza un tetto la cartella con migliaia di
    // omonimi bloccherebbe la scheda in un ciclo infinito.
    if (counter > MAX_NATIVE_RENAME_ATTEMPTS) {
      throw new Error(
        `Impossibile trovare un nome libero per "${fileName}" dopo ${MAX_NATIVE_RENAME_ATTEMPTS} tentativi`
      );
    }
    candidate = `${baseName} (${counter})${ext}`;
  }
  return candidate;
}

/**
 * Copia un file già presente nella destinazione prima di sovrascriverlo.
 *
 * In modalità nativa non esiste un registro di annullamento: senza questa copia
 * "sovrascrivi" distruggerebbe il file precedente in modo irreversibile, mentre
 * lo stesso pulsante via server salva un backup. Ritorna il percorso (relativo
 * alla destinazione) della copia, oppure null se non c'era nulla da salvare.
 */
export async function backupExistingNativeFile(
  targetDir: FileSystemDirectoryHandle,
  fileName: string,
  runId: string
): Promise<string | null> {
  let existing: { getFile: () => Promise<Blob> };
  try {
    existing = await targetDir.getFileHandle(fileName);
  } catch {
    return null; // il file non esiste: nessun backup necessario
  }

  const data = await existing.getFile();
  const root = await targetDir.getDirectoryHandle(NATIVE_BACKUP_DIR, { create: true });
  const runDir = await root.getDirectoryHandle(runId, { create: true });

  // Due file diversi possono finire sullo stesso nome (es. appiattimento di
  // omonimi): la seconda copia non deve cancellare la prima, altrimenti
  // l'originale andrebbe perso comunque.
  const dot = fileName.lastIndexOf('.');
  const baseName = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  let backupName = fileName;
  for (let n = 1; ; n++) {
    try {
      await runDir.getFileHandle(backupName);
    } catch {
      break; // nome libero
    }
    if (n > MAX_NATIVE_RENAME_ATTEMPTS) {
      throw new Error(`Impossibile salvare la copia di "${fileName}": troppi omonimi nel backup`);
    }
    backupName = `${baseName} (${n})${ext}`;
  }

  const backupFile = await runDir.getFileHandle(backupName, { create: true });
  const writable = await backupFile.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (err) {
    // Una copia incompleta non protegge nulla: si annulla e si blocca l'overwrite.
    try {
      await writable.abort();
    } catch {
      // anche l'annullamento può fallire: l'errore originale è più utile
    }
    throw new Error(
      `Impossibile salvare la copia del file esistente prima di sovrascriverlo: ${(err as Error).message}`
    );
  }
  return `${NATIVE_BACKUP_DIR}/${runId}/${backupName}`;
}

/**
 * Helper to remove an entry from a source directory handle, navigating through nested folders if needed
 */
export async function removeSourceEntry(
  rootHandle: FileSystemDirectoryHandle,
  relativePath: string
): Promise<void> {
  const clean = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = clean.split('/').filter(Boolean);
  const fileName = parts.pop();
  if (!fileName) return;

  let currentHandle = rootHandle;
  for (const part of parts) {
    currentHandle = await currentHandle.getDirectoryHandle(part, { create: false });
  }
  await currentHandle.removeEntry(fileName);
}

