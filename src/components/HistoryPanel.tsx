/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import {
  History,
  RotateCcw,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';
import { ExecutionHistoryEntry } from '../types/fileMover';
import { formatDate } from '../utils/fileSystem';

interface HistoryPanelProps {
  executions: ExecutionHistoryEntry[];
  isBusy: boolean;
  notice: string | null;
  error: string | null;
  onUndo: (entry: ExecutionHistoryEntry) => void;
  onRefresh: () => void;
}

const operationLabel = (operation: ExecutionHistoryEntry['operation']) =>
  operation === 'move' ? 'Spostamento' : 'Copia';

export const HistoryPanel: React.FC<HistoryPanelProps> = ({
  executions,
  isBusy,
  notice,
  error,
  onUndo,
  onRefresh,
}) => {
  const latest = executions[0];
  const older = executions.slice(1);
  const canUndo = !!latest && !latest.undone && latest.fileCount > 0;

  return (
    <section className="bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 shadow-sm transition-colors">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-200 dark:border-indigo-500/20 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
            <History className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              5. Registro Operazioni
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Salvato dal server locale: resta disponibile dopo il riavvio
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={isBusy}
          className="px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 rounded-lg transition-colors flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
          Aggiorna
        </button>
      </div>

      {notice && (
        <div className="bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-500/30 rounded-lg p-3 text-xs text-emerald-900 dark:text-emerald-200 flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div className="bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-500/30 rounded-lg p-3 text-xs text-rose-900 dark:text-rose-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {!latest ? (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Nessuna operazione registrata. Le esecuzioni completate compariranno qui e potranno
          essere annullate.
        </p>
      ) : (
        <div className="space-y-3">
          <div className="bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800/80 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
                <span>
                  Ultima operazione: {operationLabel(latest.operation)} di {latest.fileCount} file
                </span>
                {latest.undone && (
                  <span className="text-[10px] bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300 px-1.5 py-0.5 rounded">
                    Annullata
                  </span>
                )}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                {formatDate(new Date(latest.createdAt).getTime())}
              </div>
              <div
                className="font-mono text-[11px] text-slate-600 dark:text-slate-400 truncate max-w-[420px]"
                title={latest.destFolder}
              >
                {latest.destFolder}
              </div>
            </div>

            {canUndo && (
              <button
                type="button"
                onClick={() => onUndo(latest)}
                disabled={isBusy}
                className="px-4 py-2 text-xs font-semibold text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-500/30 hover:bg-rose-100 dark:hover:bg-rose-900/50 disabled:opacity-50 rounded-lg transition-colors flex items-center gap-1.5"
              >
                <RotateCcw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
                {isBusy ? 'Annullamento...' : 'Annulla ultima operazione'}
              </button>
            )}
          </div>

          {older.length > 0 && (
            <details>
              <summary className="cursor-pointer text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 select-none">
                Operazioni precedenti ({older.length})
              </summary>
              <ul className="mt-2 divide-y divide-slate-100 dark:divide-slate-800">
                {older.map((entry) => (
                  <li
                    key={entry.id}
                    className="py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="text-slate-600 dark:text-slate-300">
                      {formatDate(new Date(entry.createdAt).getTime())} ·{' '}
                      {operationLabel(entry.operation)} di {entry.fileCount} file
                    </span>
                    <span
                      className="font-mono text-slate-500 dark:text-slate-400 truncate max-w-[280px]"
                      title={entry.destFolder}
                    >
                      {entry.destFolder}
                    </span>
                    {entry.undone && (
                      <span className="text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 px-1.5 py-0.5 rounded">
                        Annullata
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
        L&apos;annullamento è disponibile solo per l&apos;ultima operazione: riporta i file
        spostati nella posizione originale e rimuove le copie solo se non sono state modificate.
      </p>
    </section>
  );
};
