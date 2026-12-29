# Gaming Auto Clipper AI

Aplikasi web untuk mengunggah gameplay, mencari momen menarik dengan Gemini, dan mengunduh klip MP4 vertikal 1080 × 1920 (9:16) hasil pemotongan FFmpeg.

## Fitur

- Upload MP4, WEBM, MOV, dan MKV (maksimal 500 MB secara default).
- Analisis Gemini untuk momen kill, clutch, comeback, team fight, kemenangan, momen intens, dan kejadian lucu.
- Video MKV ditranscode ke MP4 sementara agar dapat dianalisis Gemini.
- Maksimal delapan klip dengan timestamp yang divalidasi terhadap durasi video.
- Konversi otomatis ke MP4 vertikal 1080 × 1920 dan tautan unduhan per klip.
- File video sumber dan file Gemini sementara dihapus setelah pemrosesan; job dan hasil klip kedaluwarsa setelah 24 jam.
- API key hanya dibaca di backend melalui `GEMINI_API_KEY`, tidak dikirim ke browser.

## Persyaratan

- Node.js 20 atau lebih baru.
- Binary FFmpeg yang mendukung encoder `libx264` dan AAC. Paket `ffmpeg-static` menyediakannya.
- FFprobe tersedia di `PATH` untuk membaca durasi video. Jika lokasinya berbeda, atur `FFPROBE_PATH`.
- API key Gemini dengan akses ke Gemini API dan pemrosesan file video.

## Instalasi lokal

```sh
npm install
cp .env.example .env
```

Isi `GEMINI_API_KEY` di `.env`, lalu ekspor nilainya ke environment sebelum menjalankan aplikasi. Contoh shell Linux/macOS:

```sh
set -a
. ./.env
set +a
npm start
```

Di Windows PowerShell, atur variabel untuk sesi saat ini lalu jalankan server:

```powershell
$env:GEMINI_API_KEY = "<GEMINI_API_KEY_ANDA>"
npm start
```

Buka `http://localhost:3000`. Periksa `http://localhost:3000/api/health` untuk mengetahui apakah server dan konfigurasi Gemini terdeteksi. Endpoint health tidak mengembalikan nilai API key.

## Environment variables

| Nama | Default | Keterangan |
| --- | --- | --- |
| `GEMINI_API_KEY` | — | Wajib untuk analisis; simpan di secret/environment setting hosting. |
| `PORT` | `3000` | Port HTTP aplikasi. |
| `MAX_UPLOAD_MB` | `500` | Batas ukuran upload dalam MB (1–2048). |
| `FFPROBE_PATH` | `PATH` | Opsional, path penuh binary FFprobe. |

`.env` telah dikecualikan dari Git. `.env.example` hanya berisi nama konfigurasi dan tidak memiliki API key.

## Menjalankan dan deployment

```sh
npm install
npm start
```

Deploy sebagai layanan Node.js yang mendukung Node 20+, penyimpanan filesystem sementara, koneksi keluar ke Gemini API, serta FFprobe. Atur `GEMINI_API_KEY` pada secret/environment variables layanan hosting, `PORT` sesuai ketentuan platform, dan pastikan `ffprobe` tersedia pada `PATH` (atau tetapkan `FFPROBE_PATH`). Build Docker atau konfigurasi layanan juga perlu menyediakan writable disk yang cukup untuk video sumber dan klip hasil. Jalankan hanya satu instance aplikasi: status job disimpan di memori proses dan tidak dibagikan antar-instance.

Folder `uploads/` dan `outputs/` dibuat otomatis ketika server berjalan; direktori ini hanya disertakan di repository melalui `.gitkeep`. Unggahan tidak disajikan secara publik, sedangkan klip hasil dapat diunduh melalui URL `/outputs/...`. Job dan file klip sementara dibersihkan setelah 24 jam.

## API

- `POST /api/upload` — unggah satu file pada field multipart `video`.
- `POST /api/jobs/:id/process` — mulai satu kali analisis untuk job yang diunggah.
- `GET /api/jobs/:id` — periksa status, progress, dan tautan klip job.
- `GET /api/health` — periksa status konfigurasi layanan.

Gemini API dan layanan hosting dapat memiliki batas kuota, durasi, serta biaya. Pastikan ukuran dan hak penggunaan video sesuai kebijakan layanan.
