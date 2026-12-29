import type { Config } from 'tailwindcss';

// Colors come from CSS variables in app/globals.css (RGB triplets), so every token
// works with alpha modifiers: bg-accent/10, border-line/60, text-muted, …
const token = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

const config: Config = {
  content: ['./app/**/*.{js,ts,jsx,tsx,mdx}', './components/**/*.{js,ts,jsx,tsx,mdx}', './hooks/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      colors: {
        canvas: token('canvas'),
        surface: token('surface'),
        'surface-2': token('surface-2'),
        line: token('line'),
        fg: token('fg'),
        muted: token('muted'),
        accent: token('accent'),
        live: token('live'),
        shine: token('shine'),
        warn: token('warn'),
        danger: token('danger'),
        you: token('you'),
      },
      fontFamily: {
        // Google Sans is installed locally; no web-font download.
        sans: ['"Google Sans"', '"Google Sans Text"', '"Product Sans"', 'system-ui', '-apple-system', '"Segoe UI"', 'sans-serif'],
      },
    },
  },
  plugins: [],
};

export default config;
