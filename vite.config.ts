import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'node:url';
import {defineConfig} from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// In un config ESM `__dirname` non esiste: serve anche alla CI Linux.
const projectRoot = path.dirname(fileURLToPath(import.meta.url));

// Il build single-file viene commitato come AVVIA_FILEMOVER.html: copiarlo
// qui dentro Vite evita di dipendere da `node -e` nella shell (Node o Bun).
function copyStandaloneHtml() {
  return {
    name: 'filemover-copy-standalone-html',
    closeBundle() {
      const src = path.resolve(projectRoot, 'dist/index.html');
      const dest = path.resolve(projectRoot, 'AVVIA_FILEMOVER.html');
      if (fs.existsSync(src)) fs.copyFileSync(src, dest);
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), viteSingleFile(), copyStandaloneHtml()],
    resolve: {
      alias: {
        '@': projectRoot,
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
