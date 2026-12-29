# Gaming Auto Clipper AI

Editor highlight gameplay berbasis Gemini untuk mengunggah video atau menganalisis tautan YouTube, TikTok, Facebook, Instagram, Twitch, X, dan URL MP4 langsung. Video dipindai dari awal sampai akhir dalam segmen ber-overlap, semua kandidat diberi skor, lalu kandidat terbaik dirender menjadi MP4 vertikal untuk Shorts, TikTok, dan Reels.

## Alur analisis

1. Memvalidasi file atau URL video. Tautan harus HTTPS dan dari platform yang didukung atau berakhiran `.mp4`; kredensial, port khusus, alamat IP langsung, dan semua alamat IPv4/IPv6 nonpublik ditolak.
2. Mengunduh sumber URL dengan `yt-dlp` melalui proxy egress terbatas ke HTTPS dan alamat publik, ke disk sementara; video tidak dimuat penuh ke RAM. Format hingga 1080p diutamakan (sisi terpendek), dengan audio AAC bila tersedia.
3. Membaca durasi dan metadata dengan FFprobe.
4. Membagi timeline menjadi segmen 300 detik dengan overlap 30 detik secara default. Semua waktu dari detik 0 sampai durasi terakhir mendapat cakupan.
5. Mengirim setiap segmen ke Gemini secara bergantian. Video visual disampling 2 FPS dan audio disertakan; sampai dua kandidat berintensitas tinggi per segmen mendapat pemeriksaan fokus ulang pada 4 FPS.
6. Memberi skor pada intensitas, kesulitan/keunikan, kejelasan, payoff, daya tarik, konteks mandiri, dan kualitas audio/visual.
7. Menggabungkan kandidat duplikat lintas batas segmen, lalu meminta Gemini membandingkan daftar kandidat lengkap secara global dan memilih maksimal jumlah klip yang diminta.
8. Merender H.264 + AAC MP4 1080 × 1920. Video sumber ditampilkan utuh di atas latar terisi blur agar aksi di tepi layar tidak terpotong.

Progres dihitung dari persentase unduhan aktual, jumlah segmen yang selesai, dan jumlah klip yang benar-benar dirender. Jika segmen gagal, job ditandai gagal dan hasil tidak dinyatakan lengkap. Job dapat dilanjutkan; segmen yang sudah selesai dan kandidatnya disimpan ke disk lokal agar tidak perlu dianalisis ulang.

## Persyaratan

- Node.js 22 atau lebih baru (juga dipakai yt-dlp sebagai runtime JavaScript).
- FFmpeg dengan encoder `libx264` dan FFprobe.
- `yt-dlp[default]` versi 2026.12.12, termasuk `yt-dlp-ejs` (dipasang oleh Docker), untuk sumber URL; upload file tidak memerlukannya. Instalasi lokal: `pip install "yt-dlp[default]==2026.12.12"`.
- Gemini API key dan koneksi keluar ke Gemini Files API/model.
- Disk writable untuk video, file segmen sementara, job, dan klip hasil.

## Menjalankan lokal

```sh
npm ci
cp .env.example .env
```

Isi `GEMINI_API_KEY` di `.env`, lalu ekspor variabel:

```sh
set -a
. ./.env
set +a
npm start
```

Pastikan `ffmpeg`, `ffprobe`, dan `yt-dlp` tersedia melalui `PATH`, atau tetapkan path eksplisit pada environment. Buka `http://localhost:3000`. Endpoint `/api/health` menunjukkan kemampuan runtime tanpa mengembalikan API key.

## Keterbatasan unduhan

- YouTube dapat meminta verifikasi bot untuk IP server cloud. Aplikasi menampilkan penyebabnya dan tidak mencoba melewatinya (tanpa cookies, CAPTCHA solver, atau sejenisnya). Gunakan unggah file sebagai alternatif.
- Selama penggabungan video dan audio, pemantau disk ikut menghitung file sementara hasil gabungan, sehingga sumber yang lebih besar dari sekitar separuh `MAX_SOURCE_GB` dapat dihentikan.

## Environment dan batas sumber daya

| Nama | Default | Keterangan |
| --- | ---: | --- |
| `GEMINI_API_KEY` | — | Secret backend, tidak pernah diberikan ke browser. |
| `PORT` | `3000` | Port HTTP aplikasi. |
| `MAX_UPLOAD_MB` | `2048` | Batas upload lokal yang dapat dikonfigurasi (1–32768 MB). |
| `MAX_SOURCE_GB` | `8` | Batas disk sumber URL, dapat dikonfigurasi (1–512 GB). Bukan batas durasi. |
| `MAX_CLIPS` | `10` | Jumlah klip maksimum yang ditawarkan UI (1–20). |
| `MIN_CLIP_SCORE` | `55` | Skor minimum untuk dipilih (0–100). |
| `ANALYSIS_SEGMENT_SECONDS` | `300` | Durasi segmen (60–1800 detik). |
| `ANALYSIS_OVERLAP_SECONDS` | `30` | Overlap antarsemen (1–120 detik); harus kurang dari setengah durasi segmen. |
| `ANALYSIS_SAMPLE_FPS` | `2` | Sampling visual seluruh timeline (1–4 FPS). Kandidat kuat dipindai ulang hingga 4 FPS. |
| `MAX_REFINEMENTS_PER_SEGMENT` | `2` | Batas pemeriksaan fokus ulang per segmen. |
| `MAX_CONCURRENT_JOBS` | `1` | Antrean proses untuk menjaga RAM/CPU (1–4). |
| `SOURCE_DOWNLOAD_TIMEOUT_MINUTES` | `360` | Timeout unduh sumber URL, dapat dikonfigurasi (1–720 menit). |
| `JOB_TTL_HOURS` | `72` | Masa simpan job/hasil sebelum pembersihan. |
| `YT_DLP_PATH` | `yt-dlp` | Path executable yt-dlp. |
| `FFMPEG_PATH` | `ffmpeg-static` | Path executable FFmpeg. |
| `FFPROBE_PATH` | `ffprobe` | Path executable FFprobe. |

Batas upload, disk sumber, waktu download, jumlah job paralel, serta panjang segmen dapat dikonfigurasi berdasarkan kapasitas hosting. Memperbesar batas tidak menambah kapasitas Railway: sesuaikan dengan persistent/ephemeral disk, RAM, CPU, kuota Gemini, serta timeout platform. Aplikasi tidak mengklaim durasi tanpa batas.

## Docker

```sh
docker build -t gaming-auto-clipper-ai .
docker run --rm -p 3000:3000 \
  -e GEMINI_API_KEY \
  -v clipper-data:/app/uploads \
  -v clipper-results:/app/outputs \
  gaming-auto-clipper-ai
```

Container memasang FFmpeg/FFprobe dan `yt-dlp`, menggunakan Node 22, serta menjalankan proses sebagai user non-root. Jangan memasukkan `.env` atau API key ke image. Volume lokal dibutuhkan agar job dan progress dapat dilanjutkan setelah restart; tanpa persistent storage, file hilang ketika instance diganti. Untuk banyak replica atau antrean lintas-instance, backend ini perlu storage dan queue bersama—implementasi sekarang memang dibatasi untuk satu instance.

## API

- `POST /api/upload` — multipart field `video`, opsional field `maxClips`.
- `POST /api/jobs` — JSON `{ "url": "https://youtu.be/VIDEO_ID", "maxClips": 8 }` untuk URL video dari platform yang didukung atau tautan MP4 langsung.
- `POST /api/jobs/:id/process` — mulai atau lanjutkan job. Segmen selesai tidak dianalisis ulang.
- `GET /api/jobs/:id` — progres, status tiap segmen, kandidat, dan tautan klip.
- `GET /api/health` — konfigurasi runtime tanpa rahasia.

## Pengujian

```sh
npm run check
npm test
docker build -t gaming-auto-clipper-ai .
```

Unit test mencakup cakupan timeline tanpa gap, overlap segmen, skor tujuh dimensi, validasi timestamp, deduplikasi kandidat, pemeringkatan, progres berbasis hasil, pemulihan segmen, dan penolakan SSRF IPv4/IPv6. Pemrosesan sebenarnya tetap bergantung pada URL yang dapat diakses, `yt-dlp`, kapasitas disk/CPU, Gemini API key, dan kuota/latensi layanan.
