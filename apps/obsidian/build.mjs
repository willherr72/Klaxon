import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const cwd = fileURLToPath(new URL('.', import.meta.url));
const output = new URL('dist/', import.meta.url);
await mkdir(output, { recursive: true });
const result = await build({
  absWorkingDir: cwd, entryPoints: ['main.cjs'], outfile: 'dist/main.js',
  platform: 'browser', format: 'cjs', target: 'es2020', bundle: true, external: ['obsidian'], metafile: true,
});
for (const file of Object.values(result.metafile.outputs)) {
  if (file.imports.some(dependency => dependency.path !== 'obsidian')) throw Error('Unexpected runtime dependency');
}
await copyFile(new URL('manifest.json', import.meta.url), new URL('manifest.json', output));
