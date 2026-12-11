import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  base: './',
  plugins: [svelte()],
  build: {
    target: 'chrome120',
    outDir: 'dist',
    emptyOutDir: true,
    // The app loads its files from the device, not over a network, so the 500 kB default warning (about download time) does not apply
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      output: {
        // The DeepFilterNet3 model is a .tar.gz, and the Android build does not ship .gz assets (the app's web server then
        // answers 404 for it). The loader looks at the file's gzip header, not its name, so it is emitted as .bin instead.
        assetFileNames: info => {
          const name = info.names?.[0] ?? info.name ?? '';
          return name.endsWith('.tar.gz') ? 'assets/[name]-[hash].bin' : 'assets/[name]-[hash][extname]';
        }
      }
    }
  }
});
