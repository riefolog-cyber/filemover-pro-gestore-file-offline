/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { Header } from './components/Header';
import { OfflineBanner } from './components/OfflineBanner';
import { FolderSelector } from './components/FolderSelector';
import { CriteriaPanel } from './components/CriteriaPanel';
import { DestinationSettingsPanel } from './components/DestinationSettingsPanel';
import { PreviewSection } from './components/PreviewSection';
import { ExecutionModal } from './components/ExecutionModal';
import { ScriptModal } from './components/ScriptModal';
import { HistoryPanel } from './components/HistoryPanel';
import {
  DestinationSettings,
  ExecutionLogEntry,
  ExecutionProgress,
  FileItem,
  FilterCriteria,
  FolderDestination,
  FolderSource,
  ServerStatus,
  ExecutionHistoryEntry,
  PreflightStatus,
  UndoExecutionResponse,
} from './types/fileMover';
import {
  backupExistingNativeFile,
  calculateBaseDestination,
  calculateDestination,
  evaluateFileFilter,
  exportMovedZip,
  findExistingNativeDestinations,
  formatBytes,
  getOrCreateDirectoryHandle,
  isActionableFile,
  parseWebkitFileList,
  plannedPreflightPaths,
  removeSourceEntry,
  resolveNativeConflict,
  scanNativeDirectory,
} from './utils/fileSystem';
import {
  NESTED_FOLDER_MESSAGE,
  SAME_FOLDER_MESSAGE,
  resolveExecutionPlan,
} from './utils/executionMode';

const DEFAULT_CRITERIA: FilterCriteria = {
  extensionMode: 'all',
  extensionList: [],
  customExtensions: '',

  nameMode: 'any',
  namePattern: '',
  nameCaseSensitive: false,

  sizeMode: 'any',
  minSizeValue: 0,
  minSizeUnit: 'MB',
  maxSizeValue: 100,
  maxSizeUnit: 'MB',

  dateMode: 'any',
  dateDays: 30,
  dateFrom: '',
  dateTo: '',

  includeSubfolders: true,
  maxDepth: 0,
  ignoreHiddenFiles: true,
};

const DEFAULT_SETTINGS: DestinationSettings = {
  operation: 'move',
  strategy: 'preserve_structure',
  customSubfolderName: 'File_Archiviati',
  conflictResolution: 'rename',
};

// Nome di default per la cartella di destinazione (logica usata in 3 punti: server, native, webkit)
const defaultDestFolderName = (baseName: string) => `${baseName}_Destinazione`;

// Rimuove il prefisso "<destName>/" dal percorso calcolato per ottenere il path relativo alla destinazione
const stripDestPrefix = (calculatedDestination: string, destName: string) => {
  const prefix = `${destName}/`;
  return calculatedDestination.startsWith(prefix)
    ? calculatedDestination.substring(prefix.length)
    : calculatedDestination;
};

// Estrae il nome cartella da un percorso assoluto (supporta / e \)
const folderNameFromPath = (fullPath: string) => {
  const parts = fullPath.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || fullPath;
};

const DEST_NOT_WRITABLE_MESSAGE =
  "La cartella di destinazione non è scrivibile (permessi insufficienti o unità non disponibile). Scegli un'altra cartella.";

const spaceMessage = (freeBytes: number, neededBytes: number) =>
  `Spazio libero insufficiente: servono ${formatBytes(neededBytes)} ma nella destinazione restano ${formatBytes(freeBytes)}.`;

const EMPTY_PROGRESS: ExecutionProgress = {
  total: 0,
  completed: 0,
  successCount: 0,
  errorCount: 0,
  skippedCount: 0,
  currentFileName: '',
  isExecuting: false,
  isComplete: false,
  logs: [],
};

export default function App() {
  const [source, setSource] = useState<FolderSource | null>(null);
  const [destination, setDestination] = useState<FolderDestination>({
    name: '',
    type: 'virtual',
  });
  const [rawFiles, setRawFiles] = useState<FileItem[]>([]);
  const [criteria, setCriteria] = useState<FilterCriteria>(DEFAULT_CRITERIA);
  const [settings, setSettings] = useState<DestinationSettings>(DEFAULT_SETTINGS);
  const [nativeErrorNotice, setNativeErrorNotice] = useState<string | null>(null);
  // Motivo per cui l'esecuzione è bloccata (es. destinazione = origine)
  const [executionBlockedReason, setExecutionBlockedReason] = useState<string | null>(null);
  // Destinazioni che esistono già sul disco (percorso relativo, minuscolo)
  const [diskConflicts, setDiskConflicts] = useState<Set<string>>(new Set());
  // Scrivibilità e spazio libero della destinazione (solo server locale)
  const [diskStatus, setDiskStatus] = useState<PreflightStatus | null>(null);
  // Dopo un'esecuzione la destinazione è cambiata: forza un nuovo preflight
  // anche se l'elenco dei percorsi pianificati è identico al precedente.
  const [conflictRefresh, setConflictRefresh] = useState(0);
  // Registro persistente delle esecuzioni (solo con server locale)
  const [historyEntries, setHistoryEntries] = useState<ExecutionHistoryEntry[]>([]);
  const [isUndoing, setIsUndoing] = useState(false);
  const [historyNotice, setHistoryNotice] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // Server direct disk status
  const [serverStatus, setServerStatus] = useState<ServerStatus>({ connected: false });

  // Execution & Modals
  const [isExecuting, setIsExecuting] = useState(false);
  const [showExecutionModal, setShowExecutionModal] = useState(false);
  const [showScriptModal, setShowScriptModal] = useState(false);
  const cancelRequestRef = useRef(false);
  const [executionProgress, setExecutionProgress] = useState<ExecutionProgress>(EMPTY_PROGRESS);

  // Check if Native File System Access API is supported by the browser
  const isNativeSupported = typeof window !== 'undefined' && 'showDirectoryPicker' in window;

  // Rileva il server locale all'avvio e, finché non risponde, riprova in
  // background con attesa crescente: se il server parte dopo l'app (o viene
  // riavviato) non serve ricaricare la pagina. Con l'HTML standalone ogni
  // tentativo fallisce in silenzio e resta comunque la modalità senza server.
  useEffect(() => {
    if (serverStatus.connected) return;

    let isMounted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 3000;

    const checkServer = async () => {
      try {
        const res = await fetch('/api/status');
        if (res.ok) {
          const data = await res.json();
          if (isMounted) {
            setServerStatus({
              connected: true,
              platform: data.platform,
              userHome: data.userHome,
              quickPaths: data.quickPaths,
            });
          }
          return;
        }
      } catch {
        // Server non ancora raggiungibile: si riprova più tardi.
      }
      if (!isMounted) return;
      timer = setTimeout(checkServer, delay);
      delay = Math.min(delay * 2, 30000);
    };

    checkServer();
    return () => {
      isMounted = false;
      if (timer) clearTimeout(timer);
    };
  }, [serverStatus.connected]);

  // Registro operazioni: il server locale lo conserva su disco.
  const refreshHistory = useCallback(async () => {
    if (!serverStatus.connected) {
      setHistoryEntries([]);
      return;
    }
    try {
      const res = await fetch('/api/history?limit=10');
      const data = await res.json();
      if (res.ok && Array.isArray(data.executions)) {
        setHistoryEntries(data.executions as ExecutionHistoryEntry[]);
      }
    } catch {
      // Registro non disponibile: la sezione mostra lo stato vuoto.
    }
  }, [serverStatus.connected]);

  useEffect(() => {
    void refreshHistory();
  }, [refreshHistory]);

  const [isBrowsingSource, setIsBrowsingSource] = useState(false);
  const [isBrowsingDest, setIsBrowsingDest] = useState(false);

  // Helper unico per mantenere il nome destinazione se già impostato, altrimenti usa il default
  const applyDefaultDestName = useCallback((baseName: string) => {
    const fallback = defaultDestFolderName(baseName);
    setDestination((prev) => ({
      ...prev,
      name: prev.name.trim() ? prev.name : fallback,
    }));
  }, []);

  const resetAll = useCallback(() => {
    cancelRequestRef.current = true;
    setSource(null);
    setDestination({ name: '', type: 'virtual' });
    setRawFiles([]);
    setCriteria(DEFAULT_CRITERIA);
    setSettings(DEFAULT_SETTINGS);
    setNativeErrorNotice(null);
    setDiskConflicts(new Set());
    setDiskStatus(null);
    setConflictRefresh((n) => n + 1);
    setExecutionBlockedReason(null);
    setHistoryNotice(null);
    setHistoryError(null);
    setExecutionProgress(EMPTY_PROGRESS);
    setIsExecuting(false);
    setShowExecutionModal(false);
    setShowScriptModal(false);
  }, []);

  // Update criteria partially
  const updateCriteria = useCallback((updated: Partial<FilterCriteria>) => {
    setCriteria((prev) => ({ ...prev, ...updated }));
  }, []);

  // Update destination settings partially
  const updateSettings = useCallback((updated: Partial<DestinationSettings>) => {
    setSettings((prev) => ({ ...prev, ...updated }));
  }, []);

  // Come eseguire l'operazione e quali combinazioni origine/destinazione sono
  // incoerenti (percorsi noti, handle del browser, server locale).
  const executionPlan = useMemo(
    () =>
      resolveExecutionPlan({
        source,
        destination,
        operation: settings.operation,
        serverConnected: serverStatus.connected,
      }),
    [source, destination, settings.operation, serverStatus.connected]
  );

  // Sblocca l'esecuzione appena la destinazione viene cambiata
  useEffect(() => {
    setExecutionBlockedReason(null);
  }, [destination.handle, destination.fullPath, destination.name]);

  // Scan folder on disk via local server
  const loadFolderFromDisk = async (folderPath: string) => {
    try {
      const res = await fetch('/api/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderPath,
          recursive: criteria.includeSubfolders,
          maxDepth: criteria.maxDepth,
        }),
      });
      const data = await res.json();
      if (res.ok && data.files) {
        setSource({
          name: data.folderName,
          type: 'server',
          fullPath: data.folderPath,
          totalFiles: data.totalFiles,
          totalSize: data.totalSize,
        });
        setRawFiles(
          // I file letti dal server non hanno ancora lo stato di selezione:
          // partono selezionati, come nelle altre modalità di scansione.
          (data.files as FileItem[]).map((f) => ({ ...f, selectedForAction: true }))
        );
        setDestination((prev) => ({
          ...prev,
          name: prev.name.trim() ? prev.name : defaultDestFolderName(data.folderName),
          fullPath: prev.fullPath || (serverStatus.connected ? defaultDestFolderName(data.folderPath) : undefined),
        }));
        setNativeErrorNotice(
          data.truncated
            ? `Scansione interrotta al limite di sicurezza (${data.totalFiles} file): restringi la cartella o la profondità per vedere tutti i file.`
            : null
        );
      } else {
        setNativeErrorNotice(data.error || 'Impossibile leggere la cartella specificata.');
      }
    } catch (err) {
      setNativeErrorNotice((err as Error).message);
    }
  };

  // Annulla l'ultima operazione registrata (spostamenti e copie).
  const handleUndoLastOperation = async (entry: ExecutionHistoryEntry) => {
    const isMove = entry.operation === 'move';
    const confirmed = window.confirm(
      `Annullare l'ultima ${isMove ? 'operazione di spostamento' : 'operazione di copia'} (${entry.fileCount} file)?\n\n` +
        (isMove
          ? 'I file torneranno nella cartella di origine; se il nome è già occupato verrà aggiunto un suffisso.'
          : 'Le copie verranno eliminate solo se non sono state modificate dopo la copia.')
    );
    if (!confirmed) return;

    setIsUndoing(true);
    setHistoryNotice(null);
    setHistoryError(null);
    let changed = false;
    try {
      const res = await fetch('/api/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ executionId: entry.id }),
      });
      const data = (await res.json()) as UndoExecutionResponse;
      if (!res.ok) {
        setHistoryError(data.error || 'Annullamento non riuscito.');
        return;
      }
      changed = true;
      const parts = [
        data.restoredCount ? `${data.restoredCount} file ripristinati` : '',
        data.removedCount ? `${data.removedCount} copie rimosse` : '',
        data.skippedCount ? `${data.skippedCount} saltati` : '',
        data.errorCount ? `${data.errorCount} errori` : '',
      ].filter(Boolean);
      setHistoryNotice(
        `Annullamento completato: ${parts.join(', ') || 'nessuna modifica necessaria'}.`
      );
      const firstError = data.results?.find((r) => r.status === 'error');
      if (firstError) setHistoryError(firstError.message);
    } catch (err) {
      setHistoryError((err as Error).message);
    } finally {
      setIsUndoing(false);
      await refreshHistory();
      if (changed && source?.fullPath) {
        await loadFolderFromDisk(source.fullPath);
      }
      setConflictRefresh((n) => n + 1);
    }
  };

  // Selezione cartella unificata: usa il picker nativo se disponibile, altrimenti Esplora Risorse via server
  const handleBrowse = async (kind: 'source' | 'dest') => {
    const setBrowsing = kind === 'source' ? setIsBrowsingSource : setIsBrowsingDest;
    // 1. Prioritize native folder picker (instant, foreground, zero latency)
    if (isNativeSupported) {
      await (kind === 'source' ? handleSelectSourceNative() : handleSelectDestNative());
      return;
    }
    if (serverStatus.connected) {
      setBrowsing(true);
      try {
        const res = await fetch('/api/browse', { method: 'POST' });
        const data = await res.json();
        if (data.selectedPath) {
          if (kind === 'source') {
            await loadFolderFromDisk(data.selectedPath);
          } else {
            setDestination({
              name: folderNameFromPath(data.selectedPath),
              type: 'server',
              fullPath: data.selectedPath,
            });
            setNativeErrorNotice(null);
          }
        }
      } catch {
        setNativeErrorNotice("Errore durante l'apertura della finestra di selezione cartella.");
      } finally {
        setBrowsing(false);
      }
    }
  };

  // Browse source directory directly with Windows Explorer
  const handleBrowseSource = () => handleBrowse('source');

  // Browse destination directory directly with Windows Explorer
  const handleBrowseDest = () => handleBrowse('dest');

  // Pick Source Native Directory
  const handleSelectSourceNative = async () => {
    try {
      // @ts-expect-error File System Access API
      const dirHandle: FileSystemDirectoryHandle = await window.showDirectoryPicker();
      const files = await scanNativeDirectory(dirHandle);
      const totalBytes = files.reduce((acc, f) => acc + f.size, 0);

      setSource({
        name: dirHandle.name,
        type: 'native',
        handle: dirHandle,
        totalFiles: files.length,
        totalSize: totalBytes,
      });
      setRawFiles(files);
      applyDefaultDestName(dirHandle.name);
      setNativeErrorNotice(null);
    } catch (err: unknown) {
      if ((err as Error)?.name !== 'AbortError') {
        setNativeErrorNotice(
          "L'accesso diretto al disco tramite il browser è limitato. Suggerimento: Avvia con AVVIA_FILEMOVER.bat per l'accesso diretto senza vincoli."
        );
      }
    }
  };

  // Pick Source via webkitdirectory input
  const handleSelectSourceWebkit = (fileList: FileList) => {
    const files = parseWebkitFileList(fileList);
    const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
    const rootName = fileList[0]?.webkitRelativePath?.split('/')[0] || 'Cartella_Origine';

    setSource({
      name: rootName,
      type: 'webkit',
      totalFiles: files.length,
      totalSize: totalBytes,
    });
    setRawFiles(files);
    applyDefaultDestName(rootName);
    setNativeErrorNotice(null);
  };

  // Pick Destination Native Directory (with write access)
  const handleSelectDestNative = async () => {
    try {
      // @ts-expect-error File System Access API
      const dirHandle: FileSystemDirectoryHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      setDestination({
        name: dirHandle.name,
        type: 'native',
        handle: dirHandle,
      });
      setNativeErrorNotice(null);
    } catch (err: unknown) {
      if ((err as Error)?.name !== 'AbortError') {
        setNativeErrorNotice(
          "Accesso di scrittura bloccato dalle policy del browser. Avvia FileMover tramite AVVIA_FILEMOVER.bat per spostare i file direttamente su disco."
        );
      }
    }
  };

  // Pick Destination via webkitdirectory input
  const handleSelectDestWebkit = (folderName: string) => {
    setDestination({
      name: folderName,
      type: 'virtual',
    });
    setNativeErrorNotice(null);
  };

  // Manual Destination Path Set
  const handleSetDestPathManually = (path: string) => {
    setDestination({
      name: folderNameFromPath(path),
      type: serverStatus.connected ? 'server' : 'virtual',
      fullPath: path,
    });
  };

  // Re-evaluate filters and calculate destinations for all files.
  // I conflitti già presenti sul disco vengono semiati nella stessa mappa usata
  // per i file pianificati: così l'anteprima mostra il nome FINALE (es. "(1)"),
  // non quello che il server/native cambierebbe a esecuzione.
  const processedFiles = useMemo(() => {
    const existingPaths = new Set<string>(diskConflicts);

    return rawFiles.map((file) => {
      // 1. Evaluate filter rules
      const filterResult = evaluateFileFilter(file, criteria);

      if (!filterResult.matches) {
        return {
          ...file,
          matchesFilter: false,
          matchedRules: filterResult.matched,
          unmatchedRules: filterResult.unmatched,
          calculatedDestination: '',
          calculatedFilename: file.name,
          plannedRelativePath: '',
          hasConflict: false,
          willSkip: false,
        };
      }

      // 2. Percorso base (prima dei conflitti) usato dal preflight
      const base = calculateBaseDestination(file, destination.name, settings);

      // 3. Destinazione finale, con conflitti risolti secondo la strategia scelta
      const destResult = calculateDestination(file, destination.name, settings, existingPaths);

      return {
        ...file,
        matchesFilter: true,
        matchedRules: filterResult.matched,
        unmatchedRules: filterResult.unmatched,
        calculatedDestination: destResult.destinationPath,
        calculatedFilename: destResult.fileName,
        plannedRelativePath: base.relativePath,
        hasConflict: destResult.hasConflict,
        willSkip: destResult.willSkip,
      };
    });
  }, [rawFiles, criteria, destination.name, settings, diskConflicts]);

  const totalSizeToExecute = useMemo(
    () => processedFiles.filter(isActionableFile).reduce((acc, f) => acc + f.size, 0),
    [processedFiles]
  );

  const freeBytes = diskStatus?.freeBytes;
  const insufficientSpace =
    diskStatus?.enoughSpace === false &&
    typeof freeBytes === 'number' &&
    totalSizeToExecute > 0;
  const diskSpaceMessage =
    insufficientSpace && typeof freeBytes === 'number'
      ? spaceMessage(freeBytes, totalSizeToExecute)
      : null;
  const diskBlockingIssue =
    diskStatus && diskStatus.writable === false
      ? DEST_NOT_WRITABLE_MESSAGE
      : settings.operation === 'copy'
        ? diskSpaceMessage
        : null;
  const blockingIssue = executionBlockedReason ?? executionPlan.issue ?? diskBlockingIssue;
  const diskWarning =
    settings.operation === 'move' && diskSpaceMessage
      ? `${diskSpaceMessage} Se i file restano sullo stesso disco lo spostamento può comunque riuscire.`
      : null;

  // Percorsi relativi delle destinazioni pianificate (prima dei conflitti),
  // per il controllo sul disco. Usare il nome finale sarebbe instabile: se
  // "A.pdf" diventa "A (1).pdf", il preflight deve continuare a chiedere "A.pdf".
  const plannedDests = useMemo(
    () =>
      Array.from(
        new Set(
          processedFiles
            .filter((f) => f.matchesFilter && f.plannedRelativePath)
            .map((f) => f.plannedRelativePath as string)
        )
      ),
    [processedFiles]
  );
  // Con nomi "(n)" già occupati, il preflight deve controllare anche i candidati:
  // altrimenti l'anteprima direbbe "A (1).pdf" e il server scriverebbe "A (2).pdf".
  const preflightPaths = useMemo(
    () => plannedPreflightPaths(plannedDests, settings.conflictResolution),
    [plannedDests, settings.conflictResolution]
  );
  const preflightPathsKey = preflightPaths.join('\n');

  // Conflitti reali sul disco: l'anteprima non deve dichiarare "libera" una
  // destinazione dove il nome esiste già. Server locale → /api/preflight;
  // File System Access API → verifica diretta degli handle (senza creare cartelle).
  useEffect(() => {
    const serverMode =
      serverStatus.connected && destination.type === 'server' && !!destination.fullPath;
    const nativeMode = !serverMode && !!destination.handle;

    if ((!serverMode && !nativeMode) || preflightPaths.length === 0) {
      setDiskConflicts(new Set<string>());
      setDiskStatus(null);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        if (serverMode && destination.fullPath) {
          const res = await fetch('/api/preflight', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              destFolder: destination.fullPath,
              paths: preflightPaths,
              totalSize: totalSizeToExecute,
            }),
          });
          const data = await res.json();
          if (!cancelled && res.ok && Array.isArray(data.conflicts)) {
            setDiskConflicts(new Set(data.conflicts.map((p: string) => p.toLowerCase())));
            setDiskStatus({
              writable: data.writable !== false,
              freeBytes: typeof data.freeBytes === 'number' ? data.freeBytes : null,
              enoughSpace: typeof data.enoughSpace === 'boolean' ? data.enoughSpace : null,
              destExists: !!data.destExists,
            });
          }
        } else if (destination.handle) {
          const conflicts = await findExistingNativeDestinations(
            destination.handle,
            preflightPaths
          );
          if (!cancelled) {
            setDiskConflicts(conflicts);
            setDiskStatus(null);
          }
        }
      } catch {
        // Controllo best-effort: senza risposta resta la stima del client
        if (!cancelled) setDiskStatus(null);
      }
    }, 400);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // preflightPathsKey riassume il contenuto della lista
  }, [
    serverStatus.connected,
    destination.type,
    destination.fullPath,
    destination.handle,
    settings.conflictResolution,
    preflightPathsKey,
    totalSizeToExecute,
    conflictRefresh,
  ]);

  // Toggle single file selection
  const handleToggleFile = useCallback((fileId: string) => {
    setRawFiles((prev) =>
      prev.map((f) => (f.id === fileId ? { ...f, selectedForAction: !f.selectedForAction } : f))
    );
  }, []);

  // Toggle all matched files selection
  const handleToggleAll = useCallback(
    (selected: boolean) => {
      const matchedIds = new Set(
        processedFiles.filter((f) => f.matchesFilter).map((f) => f.id)
      );
      setRawFiles((prev) =>
        prev.map((f) => (matchedIds.has(f.id) ? { ...f, selectedForAction: selected } : f))
      );
    },
    [processedFiles]
  );

  // Download reorganized ZIP bundle (optional export)
  const handleDownloadZip = async () => {
    const filesToMove = processedFiles.filter(isActionableFile);
    if (filesToMove.length === 0 || !destination.name.trim()) return;

    try {
      const zipBlob = await exportMovedZip(filesToMove, destination.name);
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${destination.name || 'Archivio'}_${new Date().toISOString().slice(0, 10)}.zip`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      // Senza questo avviso un archivio rifiutato (troppo grande) sembrerebbe
      // un clic senza effetto.
      console.error('Errore creazione ZIP:', err);
      setNativeErrorNotice(
        `Archivio ZIP non creato: ${(err as Error)?.message || 'errore sconosciuto'}`
      );
    }
  };

  // Request cancellation of the running operation (checked between files)
  const handleCancelExecution = useCallback(() => {
    cancelRequestRef.current = true;
    setExecutionProgress((prev) =>
      prev.isComplete ? prev : { ...prev, currentFileName: 'Annullamento in corso...' }
    );
  }, []);

  // Execute Move / Copy operation REAL ON DISK
  const handleExecuteOperation = async () => {
    const filesToMove = processedFiles.filter(isActionableFile);
    const destName = destination.fullPath || destination.name;
    if (filesToMove.length === 0 || !destName.trim()) return;

    if (executionPlan.issue) {
      setExecutionBlockedReason(executionPlan.issue);
      return;
    }

    // Con gli handle nativi non esistono percorsi assoluti confrontabili, ma
    // isSameEntry (uguale) e resolve() (discendente) coprono entrambi i casi
    // pericolosi: destinazione = origine oppure annidata dentro l'origine.
    if (source?.handle && destination.handle) {
      const sameFolder = await source.handle.isSameEntry(destination.handle).catch(() => false);
      const nested =
        !sameFolder &&
        ((await source.handle.resolve(destination.handle).catch(() => null)) !== null ||
          (await destination.handle.resolve(source.handle).catch(() => null)) !== null);
      if (sameFolder || nested) {
        setExecutionBlockedReason(
          sameFolder
            ? SAME_FOLDER_MESSAGE
            : NESTED_FOLDER_MESSAGE
        );
        return;
      }
    }
    setExecutionBlockedReason(null);
    setHistoryNotice(null);
    setHistoryError(null);

    // Raggruppa le singole richieste in un'unica voce del registro.
    const executionId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `exec_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

    cancelRequestRef.current = false;
    setIsExecuting(true);
    setShowExecutionModal(true);

    const initialProgress: ExecutionProgress = {
      total: filesToMove.length,
      completed: 0,
      successCount: 0,
      errorCount: 0,
      skippedCount: 0,
      currentFileName: '',
      isExecuting: true,
      isComplete: false,
      logs: [],
    };
    setExecutionProgress(initialProgress);

    // PATHWAY 1: Local Server Connected AND both are server paths
    if (executionPlan.mode === 'server') {
      let processedByServer = 0;
      let serverUnreachable = false;
      try {
        const destFolder = destination.fullPath || destination.name;
        const logs: ExecutionLogEntry[] = [];
        let successCount = 0;
        let skippedCount = 0;
        let errorCount = 0;

        // Process one file per request so the UI shows real-time progress
        // and the operation can be cancelled between files.
        for (let i = 0; i < filesToMove.length; i++) {
          if (cancelRequestRef.current) break;

          const file = filesToMove[i];

          let res: Response;
          try {
            res = await fetch('/api/execute', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                executionId,
                operation: settings.operation,
                conflictResolution: settings.conflictResolution,
                destFolder,
                items: [
                  {
                    sourceFullPath: file.fullPath || file.relativePath,
                    destRelativePath: stripDestPrefix(file.calculatedDestination, destination.name),
                  },
                ],
              }),
            });
          } catch (netErr) {
            // Server unreachable: nessun percorso browser alternativo, il catch
            // esterno chiude l'operazione. Lo stato del server va aggiornato,
            // altrimenti l'app continua a crederlo connesso.
            serverUnreachable = true;
            throw netErr;
          }

          const data = await res.json();
          const r = (data?.results || [])[0] as
            | {
                sourcePath: string;
                destPath?: string;
                status: 'success' | 'error' | 'skipped';
                message: string;
              }
            | undefined;

          if (!res.ok || !r) {
            errorCount++;
            logs.unshift({
              id: `log_err_${i}_${file.name}`,
              timestamp: new Date().toISOString(),
              fileName: file.name,
              sourcePath: file.relativePath,
              destPath: file.calculatedDestination,
              action: settings.operation,
              status: 'error',
              message: data?.error || r?.message || 'Operazione non riuscita',
            });
          } else {
            if (r.status === 'success') successCount++;
            else if (r.status === 'skipped') skippedCount++;
            else errorCount++;

            logs.unshift({
              id: `log_${i}_${file.name}`,
              timestamp: new Date().toISOString(),
              fileName: file.name,
              sourcePath: r.sourcePath || file.relativePath,
              destPath: r.destPath || file.calculatedDestination,
              action: settings.operation,
              status: r.status,
              message: r.message,
            });
          }

          setExecutionProgress({
            total: filesToMove.length,
            completed: i + 1,
            successCount,
            errorCount,
            skippedCount,
            currentFileName: file.name,
            isExecuting: i + 1 < filesToMove.length && !cancelRequestRef.current,
            isComplete: i + 1 === filesToMove.length || cancelRequestRef.current,
            logs,
          });
          processedByServer = i + 1;
        }

        const cancelled = cancelRequestRef.current;
        setExecutionProgress((prev) => ({
          ...prev,
          isExecuting: false,
          isComplete: true,
          currentFileName: cancelled ? 'Operazione annullata' : 'Completato con successo',
        }));
        await refreshHistory();

        // If move was selected, reload the source directory so moved files disappear
        if (settings.operation === 'move' && source?.fullPath) {
          await loadFolderFromDisk(source.fullPath);
        }
        setConflictRefresh((n) => n + 1);
        setIsExecuting(false);
        return;
      } catch (err) {
        // Con la destinazione su disco non esiste un percorso browser
        // alternativo: riprovare con gli handle farebbe fallire ogni file.
        console.error('Server execute failed:', err);
        if (serverUnreachable) {
          setServerStatus((prev) => ({ ...prev, connected: false }));
        }
        setExecutionProgress((prev) => ({
          ...prev,
          isExecuting: false,
          isComplete: true,
          currentFileName:
            processedByServer > 0
              ? 'Operazione interrotta: server locale non raggiungibile'
              : 'Server locale non raggiungibile: nessun file modificato',
        }));
        await refreshHistory();
        if (processedByServer > 0 && settings.operation === 'move' && source?.fullPath) {
          await loadFolderFromDisk(source.fullPath);
        }
        setConflictRefresh((n) => n + 1);
        setIsExecuting(false);
        return;
      }
    }

    // PATHWAY 2: Native File System Access API
    const logs: ExecutionLogEntry[] = [];
    let successCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    const movedIds = new Set<string>();

    const destDirHandle = destination.handle;
    const isMove = settings.operation === 'move';

    for (let i = 0; i < filesToMove.length; i++) {
      if (cancelRequestRef.current) break;

      const file = filesToMove[i];

      // Small delay for smooth UI responsiveness
      await new Promise((resolve) => setTimeout(resolve, 50));

      try {
        if (!destDirHandle) {
          throw new Error(
            'Nessuna cartella di scrittura autorizzata. Seleziona la destinazione con "Sfoglia Cartella" oppure avvia con AVVIA_FILEMOVER.bat.'
          );
        }
        const targetRelPath = stripDestPrefix(file.calculatedDestination, destination.name);
        const parts = targetRelPath.split('/');
        const originalName = parts.pop() || file.name;
        const subPath = parts.join('/');

        // Get or create destination subdirectory
        const targetDir = await getOrCreateDirectoryHandle(destDirHandle, subPath);

        // Apply the chosen conflict strategy against files already on disk
        const resolvedName = await resolveNativeConflict(
          targetDir,
          originalName,
          settings.conflictResolution
        );

        if (resolvedName === null) {
          skippedCount++;
          logs.unshift({
            id: `log_skip_${i}_${file.name}`,
            timestamp: new Date().toISOString(),
            fileName: file.name,
            sourcePath: file.relativePath,
            destPath: file.calculatedDestination,
            action: settings.operation,
            status: 'skipped',
            message: 'Saltato: file già presente nella destinazione',
          });
        } else {
          const fileName = resolvedName;
          const resolvedDest =
            file.calculatedDestination.slice(
              0,
              file.calculatedDestination.length - originalName.length
            ) + fileName;

          // Get file content
          let blobData: Blob | null = null;
          if (file.handle) {
            const f = await file.handle.getFile();
            blobData = f;
          } else if (file.fileBlob) {
            blobData = file.fileBlob;
          }

          if (!blobData) {
            throw new Error('Contenuto file non disponibile nel browser (ricarica la cartella di origine).');
          }

          // In modalità nativa non esiste un registro di annullamento: prima di
          // sovrascrivere, il file presente viene copiato in una sottocartella di
          // backup, come fa già il percorso via server.
          let backupPath: string | null = null;
          if (settings.conflictResolution === 'overwrite') {
            backupPath = await backupExistingNativeFile(targetDir, fileName, executionId);
          }

          const newFileHandle = await targetDir.getFileHandle(fileName, { create: true });
          const writable = await newFileHandle.createWritable();
          await writable.write(blobData);
          await writable.close();

          // If move and we have source directory handle, remove source file
          if (isMove && source?.handle) {
            try {
              await removeSourceEntry(source.handle, file.relativePath);
            } catch (delErr) {
              // La copia è riuscita ma l'originale è ancora al suo posto:
              // dichiarare "spostato" nasconderebbe un doppione all'utente.
              throw new Error(
                `Copia riuscita ma rimozione dell'originale non riuscita: ${(delErr as Error)?.message || 'errore sconosciuto'}`
              );
            }
          }

          successCount++;
          if (isMove) movedIds.add(file.id);
          logs.unshift({
            id: `log_${i}_${file.name}`,
            timestamp: new Date().toISOString(),
            fileName: file.name,
            sourcePath: file.relativePath,
            destPath: resolvedDest,
            action: settings.operation,
            status: 'success',
            message: `${isMove ? 'Spostato fisicamente su disco in' : 'Copiato fisicamente su disco in'} ${resolvedDest}${
              backupPath ? ` (versione precedente salvata in ${backupPath})` : ''
            }`,
          });
        }
      } catch (err: unknown) {
        errorCount++;
        logs.unshift({
          id: `log_err_${i}_${file.name}`,
          timestamp: new Date().toISOString(),
          fileName: file.name,
          sourcePath: file.relativePath,
          destPath: file.calculatedDestination,
          action: settings.operation,
          status: 'error',
          message: `Errore: ${(err as Error)?.message || 'Operazione non riuscita'}`,
        });
      }

      setExecutionProgress({
        total: filesToMove.length,
        completed: i + 1,
        successCount,
        errorCount,
        skippedCount,
        currentFileName: file.name,
        isExecuting: i + 1 < filesToMove.length && !cancelRequestRef.current,
        isComplete: i + 1 === filesToMove.length || cancelRequestRef.current,
        logs,
      });
    }

    // Finalize when cancelled before the last file
    if (cancelRequestRef.current) {
      setExecutionProgress((prev) => ({
        ...prev,
        isExecuting: false,
        isComplete: true,
        currentFileName: 'Operazione annullata',
      }));
    }

    // Remove from the UI only the files actually moved on disk
    if (isMove) {
      setRawFiles((prev) => prev.filter((f) => !movedIds.has(f.id)));
    }

    setConflictRefresh((n) => n + 1);
    setIsExecuting(false);
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans selection:bg-indigo-500 selection:text-white transition-colors duration-200">
      <Header onReset={resetAll} hasFiles={rawFiles.length > 0} />
      <OfflineBanner />

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        {/* 1. SELEZIONE CARTELLE (ORIGINE E DESTINAZIONE) */}
        <FolderSelector
          source={source}
          destination={destination}
          serverStatus={serverStatus}
          onBrowseSource={handleBrowseSource}
          onBrowseDest={handleBrowseDest}
          isBrowsingSource={isBrowsingSource}
          isBrowsingDest={isBrowsingDest}
          onSetSourcePathManually={loadFolderFromDisk}
          onSetDestPathManually={handleSetDestPathManually}
          onSelectSourceNative={handleSelectSourceNative}
          onSelectSourceWebkit={handleSelectSourceWebkit}
          onSelectDestNative={handleSelectDestNative}
          onSelectDestWebkit={handleSelectDestWebkit}
          onSetDestName={(name) =>
            setDestination((prev) => ({
              ...prev,
              name,
              fullPath: serverStatus.connected ? name : prev.fullPath,
            }))
          }
          isNativeSupported={isNativeSupported}
          nativeErrorNotice={nativeErrorNotice}
          onDismissNativeError={() => setNativeErrorNotice(null)}
        />

        {/* 2 & 3. CRITERI DI FILTRO E IMPOSTAZIONI DI DESTINAZIONE */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7">
            <CriteriaPanel
              criteria={criteria}
              onChange={updateCriteria}
              onResetCriteria={() => setCriteria(DEFAULT_CRITERIA)}
              matchedCount={processedFiles.filter((f) => f.matchesFilter).length}
              totalCount={rawFiles.length}
            />
          </div>

          <div className="lg:col-span-5">
            <DestinationSettingsPanel
              settings={settings}
              onChange={updateSettings}
              destFolderName={destination.fullPath || destination.name}
            />
          </div>
        </div>

        {/* 4. ANTEPRIMA OBBLIGATORIA ED ESECUZIONE */}
        <PreviewSection
          files={processedFiles}
          destFolderName={destination.fullPath || destination.name}
          settings={settings}
          onToggleFile={handleToggleFile}
          onToggleAll={handleToggleAll}
          onExecute={handleExecuteOperation}
          isExecuting={isExecuting}
          blockingIssue={blockingIssue}
          diskWarning={diskWarning}
        />

        {/* 5. REGISTRO PERSISTENTE E ANNULLAMENTO */}
        {serverStatus.connected && (
          <HistoryPanel
            executions={historyEntries}
            isBusy={isUndoing}
            notice={historyNotice}
            error={historyError}
            onUndo={handleUndoLastOperation}
            onRefresh={refreshHistory}
          />
        )}
      </main>

      {/* MODALE DI ESECUZIONE FISICA SUL DISCO */}
      {showExecutionModal && (
        <ExecutionModal
          progress={executionProgress}
          operation={settings.operation}
          destFolderName={destination.fullPath || destination.name}
          hasNativeHandle={!!destination.handle}
          isServerConnected={serverStatus.connected}
          onClose={() => setShowExecutionModal(false)}
          onDownloadZip={handleDownloadZip}
          onOpenScriptModal={() => setShowScriptModal(true)}
          onCancel={handleCancelExecution}
        />
      )}

      {/* MODALE SCRIPT OPZIONALE */}
      {showScriptModal && (
        <ScriptModal
          files={processedFiles.filter(isActionableFile)}
          sourceFolderName={source?.fullPath || source?.name || 'Origine'}
          settings={settings}
          onClose={() => setShowScriptModal(false)}
        />
      )}
    </div>
  );
}
