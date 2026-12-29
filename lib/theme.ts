// Theme preference shared by the root layout (server, reads the cookie) and
// hooks/useTheme (client, writes it).
export type ThemePref = 'system' | 'dark' | 'light';

export const THEME_COOKIE = 'sidekick_theme';

export function parseThemePref(value: string | undefined | null): ThemePref {
  return value === 'dark' || value === 'light' ? value : 'system';
}
