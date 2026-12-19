// Chromium cannot serve tauri:// pages. Give only the bridge a WebKit-style URL with a null origin.
// All other code, including the URL and marker checks in the packaged bundle, runs unchanged.
export const linuxLocation = {
  name: 'synthetic-linux-location',
  enforce: 'pre',
  transform(source, id) {
    if (id.endsWith('/src/native-development.ts')) {
      return `const location = new URL(globalThis.linuxEntry ?? globalThis.location.href.replace(
        'http://tauri.localhost/', 'tauri://localhost/'));\n` + source;
    }
  },
};
