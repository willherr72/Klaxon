import { readFileSync } from 'node:fs';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';
import { developmentOrigin, requireDeploymentOrigin } from './build-config.mjs';
import { plannerPwa } from './src/pwa/build.mjs';
import { releaseNotes } from '../../scripts/prepare-release.mjs';

// The release version, shown at the foot of Settings. The native package carries the same number as the installers.
const { version } = JSON.parse(readFileSync(new URL('../native/package.json', import.meta.url), 'utf8'));

export default defineConfig(({ mode }) => {
  const origin = developmentOrigin(mode, process.env.KLAXON_PUBLIC_DEV_ORIGIN);
  const installable = mode === 'browser-planner-pwa';
  const plannerOrigin = mode === 'browser-planner' || installable
    ? requireDeploymentOrigin(process.env.KLAXON_PUBLIC_PLANNER_ORIGIN, 'KLAXON_PUBLIC_PLANNER_ORIGIN') : null;
  const pwaDirectory = installable ? new URL(plannerOrigin).hostname.split('.')[0] : null;
  const workerPolicy = installable ? "worker-src 'self'; manifest-src 'self'" : "worker-src 'none'";
  const ownerPlatform = mode === 'native-windows-owner' ? 'windows' : mode === 'native-android-owner' ? 'android' : null;
  const ownerOrigin = ownerPlatform
    ? requireDeploymentOrigin(process.env.KLAXON_PLANNER_ORIGIN, 'KLAXON_PLANNER_ORIGIN') : null;
  const sideBySide = Boolean(ownerPlatform && process.env.KLAXON_PLANNER_SIDE_BY_SIDE === '1');
  // Ship only this version's user-facing notes. The app renders text, never Markdown or HTML.
  const changes = sideBySide ? releaseNotes(readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8'), version)
    .split(/^[-*] /m).slice(1).map(item => {
      const line = item.split(/^#/m)[0].trim();
      const heading = /^\*\*(.+?)\*\*\s*/.exec(line);
      return { title: heading?.[1], text: line.slice(heading?.[0].length ?? 0).replaceAll('**', '').replaceAll('`', '') };
    }) : [];
  const taskScheme = ownerOrigin
    ? (sideBySide ? 'klaxon-planner-' : 'klaxon-v2-') + new URL(ownerOrigin).hostname.split('.')[0]
    : 'klaxon-dev';
  const nativeOrigin = mode === 'native-development-pinned'
    ? developmentOrigin('development', process.env.KLAXON_WINDOWS_DEVELOPMENT_ORIGIN)
    : mode === 'native-android-development-pinned' ? developmentOrigin('development', process.env.KLAXON_ANDROID_DEVELOPMENT_ORIGIN)
    : mode === 'native-development' ? 'http://127.0.0.1:3230' : null;

  return {
    base: './',
    envPrefix: [],
    build: { outDir: pwaDirectory ? `dist-planner-pwa/${pwaDirectory}`
      : ownerPlatform ? `dist-${ownerPlatform}-owner` : plannerOrigin ? 'dist-planner' : 'dist' },
    define: {
      'import.meta.env.KLAXON_NATIVE_ORIGIN': JSON.stringify(nativeOrigin),
      'import.meta.env.KLAXON_OWNER_PLATFORM': JSON.stringify(ownerPlatform),
      'import.meta.env.KLAXON_TASK_LINK_SCHEME': JSON.stringify(taskScheme),
      'import.meta.env.KLAXON_NATIVE_STORAGE_SCOPE': JSON.stringify(sideBySide ? ownerOrigin : null),
      'import.meta.env.KLAXON_PLANNER_ORIGIN': JSON.stringify(ownerOrigin ?? plannerOrigin),
      'import.meta.env.KLAXON_PWA_DIRECTORY': JSON.stringify(pwaDirectory),
      'import.meta.env.KLAXON_VERSION': JSON.stringify(version),
      'import.meta.env.KLAXON_CHANGES': JSON.stringify(changes),
    },
    plugins: [
      svelte(),
      (origin || installable) && plannerPwa(pwaDirectory),
      plannerOrigin && {
        name: 'klaxon-browser-planner-policy',
        transformIndexHtml: () => [{
          tag: 'meta', injectTo: 'head-prepend',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: `connect-src ${plannerOrigin} ${plannerOrigin.replace(/^https:/, 'wss:')}; ${workerPolicy}; base-uri 'none'; form-action 'none'`,
          },
        }],
      },
      {
        name: 'klaxon-development-origin',
        transformIndexHtml: () => origin ? [{
          tag: 'meta',
          attrs: { name: 'klaxon-development-origin', content: origin },
        }] : [],
      },
    ],
  };
});
