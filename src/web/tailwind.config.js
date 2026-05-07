/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: {
          950: '#0b0d12',
          900: '#11141c',
          800: '#1a1f2b',
          700: '#252b3a',
          500: '#5a6478',
          300: '#a4adbf',
          100: '#dbe1ea',
        },
        accent: {
          DEFAULT: '#c9a96e',
          dark: '#a98851',
        },
      },
      fontFamily: {
        serif: ['"Cormorant Garamond"', 'Georgia', 'serif'],
        sans: ['"Inter"', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
