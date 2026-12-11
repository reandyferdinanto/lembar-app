import './globals.css';
import { THEME_COLOR } from '@/src/lib/theme';

export const metadata = {
  title: 'Lembar · Studio OCR',
  description: 'Pindai foto dan PDF menjadi Word atau Excel dengan tabel asli.',
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: THEME_COLOR,
};

export default function RootLayout({ children }) {
  return (
    <html lang="id">
      <head>
        <link rel="stylesheet" href="/vendor/icons.css" />
      </head>
      <body data-theme-version="light" data-primary="color_2">
        {children}
      </body>
    </html>
  );
}
