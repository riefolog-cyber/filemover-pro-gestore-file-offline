/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * DEV SERVER (richiede `npm install`): Express + middleware Vite con HMR.
 * Usato da `npm run dev` (tsx server.ts).
 * Per l'avvio standalone senza dipendenze vedi server.js (usato da AVVIA_FILEMOVER.bat).
 * La logica delle API vive in apiCore.js ed è condivisa con server.js: qui
 * resta solo il trasporto HTTP e il frontend in sviluppo.
 */

import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import { createApi, isSameOriginRequest } from './apiCore.js';

const isProd = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;
// Di default il server espone API che spostano/cancellano file: resta quindi
// attestato solo su loopback. Per accesso LAN occorre impostare HOST=0.0.0.0
// e autorizzare esplicitamente gli host con FILEMOVER_ALLOWED_HOSTS (vedi .env.example).
const HOST = process.env.HOST || '127.0.0.1';

const api = createApi();

type ApiResult = { status: number; body: unknown };

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  // Le API accettano solo richieste della stessa origine (vedi isSameOriginRequest)
  app.use('/api', (req, res, next) => {
    if (!isSameOriginRequest(req)) {
      res.status(403).json({ error: 'Richiesta bloccata: origine non autorizzata' });
      return;
    }
    next();
  });

  // Gli handler sono gli stessi di server.js e restituiscono { status, body }:
  // qui si traduce soltanto in una risposta Express.
  const send = async (res: express.Response, run: () => Promise<ApiResult>) => {
    try {
      const result = await run();
      res.status(result.status).json(result.body);
    } catch (err) {
      console.error('[FileMover Pro] Errore API non gestito:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  };

  app.get('/api/status', (_req, res) => send(res, () => api.status()));
  app.get('/api/drives', (_req, res) => send(res, () => api.drives()));
  app.post('/api/list-dir', (req, res) => send(res, () => api.listDir(req.body)));
  app.post('/api/create-dir', (req, res) => send(res, () => api.createDir(req.body)));
  app.post('/api/browse', (_req, res) => send(res, () => api.browse()));
  app.post('/api/scan', (req, res) => send(res, () => api.scan(req.body)));
  app.post('/api/preflight', (req, res) => send(res, () => api.preflight(req.body)));
  app.get('/api/history', (req, res) => send(res, () => api.listHistory(req.query.limit)));
  app.post('/api/undo', (req, res) => send(res, () => api.undo(req.body)));
  app.post('/api/execute', (req, res) => send(res, () => api.execute(req.body)));

  // Un endpoint inesistente deve rispondere 404, non restituire l'app come se
  // fosse una risposta valida (server.js fa lo stesso).
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API non trovata' });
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
    api.flush();
  } finally {
    console.log(`[FileMover Pro] Server arrestato (${signal})`);
    process.exit(0);
  }
};
process.on('exit', () => api.flush());
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startServer().catch((err) => {
  console.error('[FileMover Pro] Errore di avvio server:', err);
  process.exit(1);
});
