/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Repositori ini berada di dalam repo induk; tunjuk akar sendiri supaya
  // Turbopack tidak mencari di luar folder aplikasi.
  turbopack: { root: process.cwd() },
  // Pustaka berat dimuat apa adanya oleh Node, bukan dibundel Next. Mesin OCR
  // butuh berkas .wasm/.node di samping modulnya.
  serverExternalPackages: [
    '@embedpdf/pdfium',
    '@napi-rs/canvas',
    '@pdf-lib/fontkit',
    '@tesseract.js-data/eng',
    '@tesseract.js-data/ind',
    'docx',
    'exceljs',
    'jszip',
    'pdf-lib',
    'pdf-parse',
    'pdfjs-dist',
    'sharp',
    'stripe',
    'tesseract.js',
  ],
  // Route handler memuat mesin dari cakram saat runtime, jadi berkas .cjs harus
  // ikut tersalin bila aplikasi dijalankan dalam mode standalone.
  outputFileTracingIncludes: {
    '/api/**': [
      './engine.cjs',
      './pdf.cjs',
      './positioned.cjs',
      './glyphs.cjs',
      './gridDetect.cjs',
      './tableDetect.cjs',
      './original-layout.cjs',
      './lib/**/*.cjs',
    ],
  },
};

export default nextConfig;
