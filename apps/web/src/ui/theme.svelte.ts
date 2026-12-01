/**
 * The planner theme, shared by the shell (which applies it and offers a quick light/dark toggle)
 * and Settings (which offers the full Dark/Light/System choice). Persisted per device.
 */
export type Theme = 'system' | 'light' | 'dark';

const themeKey = 'klaxon.planner.theme';

function readTheme(): Theme {
  try {
    const saved = typeof window === 'undefined' ? null : window.localStorage.getItem(themeKey);
    // The approved Klaxon 2.0 reference is dark-first; System and Light stay one choice away.
    return saved === 'light' || saved === 'system' ? saved : 'dark';
  } catch {
    return 'dark';
  }
}

export const theme = $state({ value: readTheme() });

export function setTheme(next: Theme) {
  theme.value = next;
  try {
    window.localStorage.setItem(themeKey, next);
  } catch {
    // The current page can still use the selected theme when storage is unavailable.
  }
}
