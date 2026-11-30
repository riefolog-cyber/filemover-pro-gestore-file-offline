/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Decide COME eseguire l'operazione (server locale o File System Access API).
 * Origine e destinazione possono essere state scelte con meccanismi diversi:
 * in quel caso i percorsi o i contenuti non sono disponibili all'altro lato e
 * l'operazione fallirebbe file per file (o peggio direbbe "spostato" senza
 * rimuovere gli originali). Meglio bloccare subito con un messaggio chiaro.
 */

import { FolderDestination, FolderSource, OperationAction } from '../types/fileMover';

export type ExecutionMode = 'server' | 'native' | 'none';

export const SAME_FOLDER_MESSAGE =
  'La cartella di destinazione coincide con quella di origine: i file verrebbero solo rinominati sul posto. Scegli una cartella diversa.';

export const NESTED_FOLDER_MESSAGE =
  'La cartella di destinazione è annidata dentro quella di origine (o viceversa): una nuova esecuzione sposterebbe di nuovo i file già archiviati. Scegli una cartella separata.';

export const SERVER_SOURCE_NATIVE_DEST_MESSAGE =
  "L'origine è stata letta dal server locale: i file non sono disponibili nel browser. Indica la destinazione con un percorso di cartella (es. C:\\Archivio) oppure ricarica l'origine dal browser.";

export const NATIVE_SOURCE_SERVER_DEST_MESSAGE =
  "L'origine è stata caricata dal browser e non espone percorsi assoluti: il server locale non può raggiungerla. Seleziona la destinazione con \"Sfoglia Cartella\" oppure carica l'origine indicando il suo percorso.";

export const WEBKIT_MOVE_MESSAGE =
  "La cartella di origine è stata caricata dal browser e non consente di eliminare gli originali: per spostare i file avvia con AVVIA_FILEMOVER.bat oppure scegli Copia.";

/** Confronto tra percorsi di cartella noti (separatori, slash finale, maiuscole Windows). */
export function normalizeFolderPath(p?: string): string {
  const normalized = (p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return normalized || (p ? '/' : '');
}

/** 'unknown' quando almeno un percorso non è noto (es. handle del browser). */
export function folderRelation(
  a?: string,
  b?: string
): 'same' | 'nested' | 'separate' | 'unknown' {
  const x = normalizeFolderPath(a);
  const y = normalizeFolderPath(b);
  if (!x || !y) return 'unknown';
  if (x === y) return 'same';
  if (x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return 'nested';
  return 'separate';
}

export function resolveExecutionPlan(params: {
  source: FolderSource | null;
  destination: FolderDestination;
  operation: OperationAction;
  serverConnected: boolean;
}): { mode: ExecutionMode; issue: string | null } {
  const { source, destination, operation, serverConnected } = params;
  const destLabel = (destination.fullPath || destination.name || '').trim();
  if (!source || !destLabel) return { mode: 'none', issue: null };

  const relation = folderRelation(source.fullPath, destination.fullPath);
  if (relation === 'same') return { mode: 'none', issue: SAME_FOLDER_MESSAGE };
  if (relation === 'nested') return { mode: 'none', issue: NESTED_FOLDER_MESSAGE };

  const serverReady =
    serverConnected &&
    source.type === 'server' &&
    !!source.fullPath &&
    destination.type === 'server' &&
    !!destination.fullPath;
  if (serverReady) return { mode: 'server', issue: null };

  if (destination.handle) {
    // I file scansionati dal server non hanno contenuto/handle nel browser.
    if (source.type === 'server') {
      return { mode: 'none', issue: SERVER_SOURCE_NATIVE_DEST_MESSAGE };
    }
    // Con l'input webkit i file hanno il contenuto ma non l'handle di origine:
    // si può copiare, non eliminare gli originali.
    if (operation === 'move' && !source.handle) {
      return { mode: 'none', issue: WEBKIT_MOVE_MESSAGE };
    }
    return { mode: 'native', issue: null };
  }

  // Destinazione su disco scelta dal server, ma origine senza percorsi assoluti.
  if (serverConnected && destination.type === 'server' && destination.fullPath) {
    if (source.type !== 'server') {
      return { mode: 'none', issue: NATIVE_SOURCE_SERVER_DEST_MESSAGE };
    }
  }

  // Nessun target di scrittura: resta il flusso "sandbox" (ZIP/script), che
  // l'app mostra dopo il tentativo. Non bloccare qui.
  return { mode: 'none', issue: null };
}
