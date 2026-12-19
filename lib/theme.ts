/**
 * Theme preference storage key + pre-paint init script.
 *
 * Shared between the server root layout (inserted inline in `<head>`) and the
 * client ThemeProvider. Kept in a non-`'use client'` module so the server
 * component receives the actual script string.
 */
export const THEME_STORAGE_KEY = 'megatube.theme';

export const themeInitScript = `(function(){try{var s=localStorage.getItem('${THEME_STORAGE_KEY}');var t=s==='light'||s==='dark'?s:(window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches?'light':'dark');document.documentElement.dataset.theme=t;}catch(e){document.documentElement.dataset.theme='dark';}})();`;
