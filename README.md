# Gaming Auto Clipper AI

Aplikasi web awal untuk mengunggah rekaman gameplay, meminta Gemini mendeteksi momen menarik, lalu memotong momen tersebut menjadi MP4 vertikal 9:16 menggunakan FFmpeg.

## Fitur yang sudah disiapkan
- Antarmuka web sederhana yang bisa dibuka dari HP.
- Upload video MP4, WEBM, MOV, dan MKV.
- Analisis video dengan Gemini 2.5 Flash.
- Maksimal 8 timestamp momen menarik.
- Pemotongan klip dan konversi 1080x1920 MP4.
- Tautan unduh setiap klip.

## Menjalankan aplikasi
Butuh Node.js 20+ dan FFmpeg binary yang disediakan paket `ffmpeg-static`.

1. Ekstrak ZIP.
2. Jalankan `npm install`.
3. Salin `.env.example` menjadi `.env`.
4. Isi `GEMINI_API_KEY` di `.env`. Jangan pernah membagikan atau mengunggah `.env`.
5. Jalankan `npm start`.
6. Buka alamat server yang ditampilkan.

## Catatan penting
- API key hanya dibaca dari environment server, bukan browser.
- Gemini API dan hosting dapat memiliki batas kuota/biaya. Periksa kuota dan ketentuan akun sebelum memproses video besar.
- Upload file besar membutuhkan server dengan ruang disk dan memori memadai.
- Implementasi ini adalah versi awal: belum ada subtitle otomatis, pemilihan rasio crop yang mengikuti posisi karakter, antrean job persisten, autentikasi, atau pembersihan otomatis file lama.
- Gunakan hanya video milik sendiri atau video yang kamu punya izin untuk mengunduh dan mengolah.
