import { build } from 'esbuild';
import { basename } from 'node:path';

// "--dev" keeps the code readable and adds a source map, for debugging in VS Code.
const dev = process.argv.includes('--dev');

// The zod library ships its error messages in about 50 languages (roughly 190 KB).
// Vectra only shows English, so every other language file is swapped for the English one.
const englishMessagesOnly = {
  name: 'english-messages-only',
  setup(bundler) {
    bundler.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/][^\\/]+\.js$/ }, (file) => {
      const name = basename(file.path);
      if (name === 'en.js' || name === 'index.js') return undefined;
      return { contents: 'export { default } from "./en.js";', loader: 'js' };
    });
  }
};

// Packs the extension and every library it uses into the one file VS Code loads.
await build({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['vscode'],
  minify: !dev,
  sourcemap: dev,
  // Library licences are listed in THIRD_PARTY_NOTICES.md, not repeated inside the bundle.
  legalComments: 'none',
  plugins: [englishMessagesOnly],
  logLevel: 'info'
});
