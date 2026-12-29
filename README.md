# Gaming Auto Clipper AI

Aplikasi web untuk memasukkan URL gameplay, mencari momen menarik dengan Gemini, dan mengunduh klip MP4 vertikal 1080 × 1920 (9:16) hasil pemotongan FFmpeg.

## Fitur

- Menerima URL publik YouTube, TikTok, Facebook, Instagram, Twitch, X, dan URL langsung berakhiran `.mp4`. Keberhasilan bergantung pada dukungan yt-dlp, akses publik, dan pembatasan tiap platform; semua tautan tidak dijamin berfungsi.
- Unduh dengan yt-dlp; URL HTTPS saja, pembatasan IP nonpublik pada URL dan setiap koneksi melalui proxy lokal, dan validasi ukuran serta durasi video.
- Tidak menggunakan cookie login, tidak melewati DRM, dan tidak mengakali pembatasan akses platform.
- Batas default 500 MB dan 3600 detik; dapat dikonfigurasi.
- Analisis Gemini untuk kill/multi-kill, clutch, comeback, team fight, victory, momen intens, dan kejadian lucu.
- Video MKV ditranscode ke MP4 sementara agar dapat dianalisis Gemini.
- Maksimal delapan klip dengan timestamp yang divalidasi terhadap durasi video.
- Konversi otomatis ke MP4 vertikal 1080 × 1920 dan tautan unduhan per klip.
- File video sumber dan file Gemini sementara dihapus setelah pemrosesan; job dan hasil klip kedaluwarsa setelah 24 jam.
- API key hanya dibaca di backend melalui `GEMINI_API_KEY`, tidak dikirim ke browser.

## Persyaratan

- Node.js 20 atau lebih baru.
- yt-dlp, FFmpeg dengan encoder `libx264` dan AAC, serta FFprobe.
- API key Gemini dengan akses ke Gemini API dan pemrosesan file video.

## Instalasi lokal

```sh
npm install
python3 -m venv .venv
. .venv/bin/activate
pip install yt-dlp
cp .env.example .env
```

Pasang FFmpeg/FFprobe dengan package manager sistem dan pastikan keduanya ada di `PATH`. Isi `GEMINI_API_KEY` di `.env`, lalu ekspor nilainya ke environment sebelum menjalankan aplikasi. Contoh shell Linux/macOS:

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
| `MAX_VIDEO_MB` | `500` | Batas ukuran video yang diunduh dalam MB (1–2048). |
| `MAX_VIDEO_DURATION_SECONDS` | `3600` | Durasi maksimum video dalam detik (1–21600). |
| `FFPROBE_PATH` | `PATH` | Opsional, path penuh binary FFprobe. |

`.env` telah dikecualikan dari Git. `.env.example` hanya berisi nama konfigurasi dan tidak memiliki API key.

## Menjalankan dan deployment

```sh
npm install
npm start
```

Jalankan pemeriksaan sintaks dan pengujian endpoint/validasi URL dengan `npm run check` dan `npm test`.

### Railway

Hubungkan repositori GitHub ke Railway dan deploy sebagai layanan dari repository root. Railway akan mendeteksi `Dockerfile`, yang memasang yt-dlp, FFmpeg, dan FFprobe bersama Node.js 20. Atur `GEMINI_API_KEY` di **Variables**; `PORT` disediakan Railway. Opsional, atur `MAX_VIDEO_MB` dan `MAX_VIDEO_DURATION_SECONDS`. Deploy ulang setelah mengubah variables.

Aplikasi memakai filesystem sementara pada container, dan status job disimpan di memori proses. Gunakan satu replica dan hindari restart saat job berjalan; video yang diunduh dan klip akan hilang saat container diganti. Untuk penggunaan persisten atau banyak replica, perlu storage dan penyimpanan job eksternal yang tidak disediakan proyek ini.

Folder `uploads/` dan `outputs/` dibuat otomatis ketika server berjalan; direktori ini hanya disertakan di repository melalui `.gitkeep`. Video sumber yang diunduh tidak disajikan secara publik, sedangkan klip hasil dapat diunduh melalui URL `/outputs/...`. Job dan file klip sementara dibersihkan setelah 24 jam.

## API

- `POST /api/jobs` — buat job dengan JSON `{ "url": "https://..." }`.
- `POST /api/jobs/:id/process` — mulai satu kali analisis untuk job video yang dibuat.
- `GET /api/jobs/:id` — periksa status, progress, dan tautan klip job.
- `GET /api/health` — periksa status konfigurasi layanan.

Gemini API dan layanan hosting dapat memiliki batas kuota, durasi, serta biaya. Pastikan ukuran dan hak penggunaan video sesuai kebijakan layanan.
