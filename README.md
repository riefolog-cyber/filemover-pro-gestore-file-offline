# FileMover Pro — Gestore File Offline

Applicazione **100% offline** per spostare, copiare e organizzare file tra cartelle con criteri avanzati (estensioni, nomi, dimensioni, date, sottocartelle) e **anteprima obbligatoria** prima di ogni operazione. Nessun dato lascia il tuo computer: niente cloud, niente telemetria, niente account.

![Offline](https://img.shields.io/badge/offline-100%25-emerald) ![License](https://img.shields.io/badge/license-Apache--2.0-blue) ![Node](https://img.shields.io/badge/node-%3E%3D18-339933)

---

## 1. Avvio rapido

### Windows — 1 clic

Fai doppio clic su **`AVVIA_FILEMOVER.bat`**. Lo script fa tutto da solo:

1. Se **nessun runtime JavaScript** è disponibile (né Node.js né Bun) → apre `AVVIA_FILEMOVER.html` nel browser (versione autonoma, vedi §5).
2. Se la porta 3000 è già occupata da FileMover Pro → la **riusa** (niente server doppi); se è occupata da altro → passa a 3001, 3002… (rispetta la variabile `PORT` se impostata).
3. Avvia `server.js` con Node.js — o con **Bun** se Node manca — (**zero dipendenze**, niente `npm install`) e aspetta che risponda davvero prima di aprire il browser.
4. Se il server non parte → lo scrive nel log (`%TEMP%\filemover-server-<porta>.log`) e apre l'HTML come ripiego.

Per arrestare il server: chiudi la finestra del terminale.

### Mac / Linux

```bash
bash AVVIA_FILEMOVER.sh
```

Stessa automazione del `.bat` (log in `/tmp/filemover-server-<porta>.log`, `Ctrl+C` per arrestare). In alternativa apri direttamente `AVVIA_FILEMOVER.html` nel browser.

### Senza Node.js (qualsiasi PC)

Apri **`AVVIA_FILEMOVER.html`**: è il build aggiornato e autonomo dell'app (single-file). Su **Chrome/Edge** fa tutto, spostamenti reali su disco inclusi; su Firefox/Safari vedi §5.

---

## 2. Come si usa (i 4 passi)

L'interfaccia guida il flusso in alto: **1. Cartelle → 2. Criteri → 3. Destinazione → 4. Anteprima Obbligatoria**.

### Passo 1–2. Cartella di origine e destinazione

- Clicca **"Sfoglia Cartella con Esplora Risorse"** per scegliere origine e destinazione.
- Oppure **digita/incolla il percorso** manualmente (es. `C:\Users\giova\Desktop\MieFoto`).
- La destinazione può essere una cartella esistente o un nuovo percorso (verrà creato).

### Passo 2b. Criteri di selezione e filtro

| Criterio | Cosa fa |
|---|---|
| **Estensioni** | Tutte, solo incluse o tutte tranne le escluse (tag rapidi + campo libero) |
| **Nome file** | Contiene / inizia / finisce / esatto / regex, con opzione maiuscole-minuscole |
| **Dimensione** | Maggiore di / minore di / compresa tra (B, KB, MB, GB) |
| **Data modifica** | Ultimi N giorni / dopo il / prima del / intervallo |
| **Sottocartelle** | Scansione ricorsiva, profondità massima, ignora file nascosti/di sistema |

Il contatore "N di M file corrispondono" si aggiorna in tempo reale.

### Passo 3. Regole di collocazione

- **Modalità**: Sposta (elimina gli originali) oppure Copia (li conserva).
- **Alberatura**: mantieni struttura originale · appiattisci tutto · raggruppa per estensione · raggruppa per data (AAAA/MM) · sottocartella personalizzata.
- **Conflitti di omonimia**: rinomina con `(1)`, `(2)`… (consigliato) · sovrascrivi · salta. Con "sovrascrivi" il file esistente viene prima copiato in `<destinazione>/.filemover-backup/<esecuzione>/`, sia via server sia in modalità browser nativa.

### Passo 4. Anteprima obbligatoria ed esecuzione

Nessun file viene toccato prima che tu prema **Avvia Spostamento/Copia**. L'anteprima mostra per ogni file: origine, dimensione, data e **destinazione calcolata**, con ricerca, filtri (conformi/esclusi/tutti), selezione singola o totale e dettaglio dei criteri soddisfatti. Con migliaia di file la tabella ne disegna solo una parte ("Mostra altri"), per non bloccare il browser: conteggi, selezioni ed esecuzione riguardano comunque l'intero elenco.

A operazione completata: barra di avanzamento, registro per-file e **report CSV** scaricabile.

---

## 3. Modalità di esecuzione

| Modalità | Quando si usa | Come |
|---|---|---|
| **Server locale** | Sempre che è attivo (banner verde "Motore Disco Diretto") | Spostamento/copia reali via API, anche tra dischi diversi |
| **Browser nativo** (Chrome/Edge) | Senza server, con permessi di scrittura concessi | File System Access API, reale su disco |
| **Script 1-clic** | Senza permessi diretti | Scarica `.ps1` / `.bat` (Windows) o `.sh` (Mac/Linux) ed eseguilo |
| **Archivio ZIP** | Solo export | ZIP con la nuova struttura già organizzata (in memoria: oltre 1,5 GB la selezione viene rifiutata con un avviso, conviene esportare a gruppi) |

Dalla modale di esecuzione puoi sempre ripiegare su ZIP o script.

Gli script generati trattano i nomi come testo letterale: il `.ps1` viene scritto in **UTF-8 con BOM** (senza, Windows PowerShell 5.1 leggerebbe gli accenti come `cp1252` e non troverebbe più i file), il `.sh` protegge `$`, backtick e apici e antepone `--` ai percorsi, il `.bat` raddoppia le `%` e non passa i percorsi come argomenti di `CALL` (che li riespanderebbe, trasformando `sconto 100%.pdf` in `sconto 100.pdf`).

---

## 4. Struttura del progetto

```
AVVIA_FILEMOVER.bat     Avvio automatico Windows (Node opzionale)
AVVIA_FILEMOVER.sh      Avvio automatico Mac/Linux
AVVIA_FILEMOVER.html    App autonoma single-file (senza Node)
server.js               Server standalone zero-dipendenze (npm start / .bat / .sh)
server.ts               Server di sviluppo Express + Vite HMR (npm run dev)
apiCore.js              Logica condivisa delle API: gli endpoint si scrivono
                        qui una volta sola, i due server fanno da trasporto
historyStore.js         Registro persistente delle esecuzioni e annullamento
fileSafety.js           Backup pre-sovrascrittura, scrivibilità e spazio libero
src/                    Frontend React + TypeScript + Tailwind
  components/           Header, FolderSelector, CriteriaPanel,
                        DestinationSettingsPanel, PreviewSection,
                        ExecutionModal, ScriptModal, OfflineBanner,
                        HistoryPanel
  utils/fileSystem.ts   Filtri, calcolo destinazioni, scan, script, ZIP
  types/fileMover.ts    Tipi condivisi
tests/smoke.test.ts     Regressioni: conflitti, preflight, API server, registro
                        persistente e annullamento
tests/scripts.test.ts   Script .ps1/.sh/.bat: escaping dei nomi difficili e
                        (dove possibile) esecuzione reale su file temporanei
```

API del server: `GET /api/status`, `GET /api/drives`, `POST /api/list-dir`, `POST /api/create-dir`, `POST /api/browse`, `POST /api/scan`, `POST /api/preflight`, `POST /api/execute`, `GET /api/history`, `POST /api/undo`. `/api/execute` accetta solo `operation` uguale a `move`/`copy` e `conflictResolution` uguale a `rename`/`overwrite`/`skip` (400 altrimenti), richiede percorsi di origine assoluti e un nome file nel percorso di destinazione; i nomi riservati di Windows (`CON`, `NUL`, `COM1`…) vengono rifiutati e un endpoint inesistente risponde 404.

### Registro e annullamento

Il server locale salva in `~/.filemover-pro/history.json` (sovrascrivibile con `FILEMOVER_HISTORY_FILE`) le ultime 20 esecuzioni. Nella sezione "5. Registro Operazioni" puoi annullare l'ultima: i file spostati tornano nella posizione originale (con un suffisso se il nome è già occupato), mentre le copie vengono eliminate solo se non sono state modificate dopo la copia. Prima di sovrascrivere, il file esistente viene spostato in `<destinazione>/.filemover-backup/<esecuzione>/` (cartella nascosta, ignorata dalle scansioni): l'annullamento lo ripristina. L'anteprima verifica anche che la destinazione sia scrivibile e che lo spazio libero basti per una copia, bloccando l'esecuzione se non è così. Il registro viene scritto in modo raggruppato (una scrittura per esecuzione, non una per file) e le cartelle di backup svuotate dall'annullamento vengono rimosse; i backup delle sovrascritture **non** annullate restano invece in `<destinazione>/.filemover-backup/` e puoi eliminarli a mano quando non servono più. Il registro resta disponibile dopo il riavvio; con la sola versione HTML senza server l'annullamento non è disponibile, ma la copia dei file sovrascritti viene creata ugualmente in `<destinazione>/.filemover-backup/` (da ripristinare a mano).

---

## 5. Senza Node.js: cosa cambia per browser

| Browser | Lettura cartelle | Scrittura diretta su disco | Alternativa |
|---|---|---|---|
| Chrome / Edge | ✔️ | ✔️ (con autorizzazione) | — |
| Firefox / Safari | ✔️ (sola lettura) | ❌ | ZIP o script generati dall'app |

---

## 6. Risoluzione problemi

| Sintomo | Causa probabile | Soluzione |
|---|---|---|
| Il `.bat` dice "server non risponde" ma poi tutto funziona | Su alcuni PC `localhost` risolve in IPv6 (`::1`) | Dalla v1.0.0 i controlli usano `127.0.0.1`: aggiorna i file ed esegui di nuovo |
| Porta 3000 occupata | Altro programma o vecchio server attivo | Il `.bat`/`.sh` riusa il server se è FileMover, altrimenti cambia porta da solo |
| "Nessuna cartella di scrittura autorizzata" | Destinazione non selezionata col picker | Riseleziona la destinazione con "Sfoglia Cartella", oppure avvia col `.bat` |
| Popup "Modalità Browser" | Server non rilevato | Normale aprendo solo l'HTML: usa Chrome/Edge per la scrittura diretta |
| `npm install` si blocca | Conflitti peer-dependency | Risolto via `.npmrc` (`legacy-peer-deps=true`); in alternativa `bun install` |
| Versione HTML datata | Build precedente ai sorgenti | `npm run build` per rigenerare `AVVIA_FILEMOVER.html` |

Log server: `%TEMP%\filemover-server-<porta>.log` (Windows) o `/tmp/filemover-server-<porta>.log` (Mac/Linux).

---

## 7. Sviluppo

Requisiti: Node.js ≥ 18. `bun install` funziona come alternativa a `npm install`; il server locale gira anche con il runtime **Bun** (`bun server.js`) e i launcher lo rilevano automaticamente se Node.js manca.

| Comando | Cosa fa |
|---|---|
| `npm run dev` | Sviluppo con HMR (`server.ts`: Express + Vite) |
| `npm start` | Produzione senza dipendenze (`server.js` puro) |
| `npm run build` | Build frontend + rigenera `AVVIA_FILEMOVER.html` (Windows/Mac/Linux) |
| `npm run lint` | Controllo tipi (`tsc --noEmit`) |
| `npm test` | Test di regressione + test degli script generati (con Bun usa `bun run test:bun`) |

La CI GitHub Actions (`.github/workflows/ci.yml`) esegue tipi, test e build e fallisce se `AVVIA_FILEMOVER.html` non corrisponde ai sorgenti.

Variabili d'ambiente (vedi `.env.example`): `PORT` (default 3000), `HOST` (default `127.0.0.1`: il server ascolta solo su questo PC; impostalo a `0.0.0.0` solo se ti serve l'accesso dalla rete, autorizzando poi gli host con `FILEMOVER_ALLOWED_HOSTS`), `NODE_ENV` (`production` = serve `dist/`, altrimenti middleware Vite — solo `server.ts`), `FILEMOVER_HISTORY_FILE` (percorso del registro operazioni). Le API rifiutano richieste da origini/host non autorizzati e la scansione è limitata a 32 livelli e 50.000 file per sicurezza.

---

## 8. Licenza

[Apache-2.0](LICENSE). Sentiti libero di usare, modificare e ridistribuire.
