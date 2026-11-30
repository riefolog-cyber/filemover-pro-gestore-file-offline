/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

// Zero-dependency pure Node.js server for instant 1-click startup on any computer.
// Usato da `npm start` e da AVVIA_FILEMOVER.bat (nessun `npm install` richiesto).
// Per lo sviluppo con HMR vedi server.ts (`npm run dev`).
// La logica delle API vive in apiCore.js ed è condivisa con server.ts: qui
// resta solo il trasporto HTTP e la consegna dei file statici, così i due
// server non possono più divergere.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi, isSameOriginRequest } from './apiCore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = process.env.PORT || 3000;
// Di default il server espone API che spostano/cancellano file: resta quindi
// attestato solo su loopback. Per accesso LAN occorre impostare HOST=0.0.0.0
// e autorizzare esplicitamente gli host con FILEMOVER_ALLOWED_HOSTS (vedi .env.example).
const HOST = process.env.HOST || '127.0.0.1';

const api = createApi();

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return; // non accumulare oltre il limite
      body += chunk;
      if (body.length > 50 * 1024 * 1024) {
        tooLarge = true;
        reject(new Error('Payload troppo grande'));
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

// Una riga per endpoint: il corpo viene passato all'handler condiviso, che
// restituisce { status, body }. Gli stessi handler servono server.ts.
const routes = {
  'GET /api/status': () => api.status(),
  'GET /api/drives': () => api.drives(),
  'POST /api/list-dir': (body) => api.listDir(body),
  'POST /api/create-dir': (body) => api.createDir(body),
  'POST /api/browse': () => api.browse(),
  'POST /api/scan': (body) => api.scan(body),
  'POST /api/preflight': (body) => api.preflight(body),
  'GET /api/history': (_body, url) => api.listHistory(url.searchParams.get('limit')),
  'POST /api/undo': (body) => api.undo(body),
  'POST /api/execute': (body) => api.execute(body),
};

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
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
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
  if (url.pathname.startsWith('/api/') && !isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'Richiesta bloccata: origine non autorizzata' });
    return;
  }

  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { error: `Richiesta non valida: ${err.message}` });
        return;
      }
    }
    const result = await handler(body, url);
    sendJson(res, result.status, result.body);
    return;
  }

  // Un endpoint inesistente non deve restituire l'app come se fosse valido.
  if (url.pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: `API non trovata: ${url.pathname}` });
    return;
  }

  // Static File Serving (limitato a dist/, altrimenti al build single-file)
  const distRoot = path.join(__dirname, 'dist');
  const rawRel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^[/\\]+/, '');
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
  const filePath =
    insideDist && isServedFile(candidate)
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
    api.flush();
  } finally {
    console.log(`[FileMover Pro] Server arrestato (${signal})`);
    process.exit(0);
  }
};
process.on('exit', () => api.flush());
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(Number(PORT), HOST, () => {
  console.log(`[FileMover Pro] Server locale pronto su http://${HOST}:${PORT}`);
});
