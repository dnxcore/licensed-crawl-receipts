import { existsSync, readFileSync } from 'node:fs';
import { defaultClientConditions, defineConfig, searchForWorkspaceRoot } from 'vite';

export default defineConfig(({ command }) => {
  // While developing, the page can also show the deployment `npm run setup` made on this computer
  // (public addresses only). A production build never contains it.
  const local = command === 'serve' && existsSync('.testnet/deployment.json')
    ? readFileSync('.testnet/deployment.json', 'utf8') : 'null';
  return {
    root: 'web',
    base: './',
    define: { __LOCAL_DEPLOYMENT__: local, global: 'globalThis' },
    resolve: { conditions: [...defaultClientConditions] },
    build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 2500 },
    server: {
      port: 4173,
      fs: {
        allow: ['web', 'src', 'publisher', 'deployments', 'examples', 'node_modules']
          .map((dir) => `${searchForWorkspaceRoot(process.cwd())}/${dir}`),
        deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.testnet/**'],
      },
    },
  };
});
