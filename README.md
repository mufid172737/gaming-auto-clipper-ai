# Gaming Auto Clipper AI

Editor highlight gameplay berbasis Gemini. Video dipindai dari awal sampai akhir dalam segmen ber-overlap, semua kandidat diberi skor dan dibandingkan secara global, lalu kandidat terbaik dirender menjadi MP4 vertikal 1080 × 1920.

## Jenis sumber

| Sumber | Yang terjadi | Hasil |
| --- | --- | --- |
| Tautan MP4 langsung (HTTPS) | FFmpeg membaca bagian yang dibutuhkan lewat HTTP Range; sumber tidak disimpan di server. | Klip MP4 otomatis |
| Unggah file | File disimpan sementara di server. | Klip MP4 |
| Tautan YouTube publik | Gemini menganalisis langsung dari URL; video tidak diunduh. | Daftar momen dan pratinjau; MP4 hanya setelah file asli dilampirkan |
| TikTok, Instagram, Facebook, Twitch, X | Ditolak, karena mengunduhnya umumnya dilarang ketentuan platform. | Set `ENABLE_PLATFORM_DOWNLOADS=1` hanya untuk konten yang berizin diunduh |

## Alur analisis

1. Memvalidasi file atau URL. Tautan harus HTTPS; kredensial, port khusus, alamat IP langsung, dan alamat nonpublik ditolak, termasuk pada setiap redirect. Koneksi keluar FFmpeg lewat proxy egress lokal dengan verifikasi sertifikat.
2. Membagi timeline menjadi segmen 300 detik dengan overlap 30 detik.
3. Menganalisis beberapa segmen sekaligus (`ANALYSIS_CONCURRENCY`). Video disampling 2 FPS dengan audio; kandidat kuat diperiksa ulang pada 4 FPS. Potongan yang terbaca tidak utuh membuat segmen gagal.
4. Memberi skor tujuh dimensi, menggabungkan duplikat, lalu meminta Gemini memeringkat semua kandidat secara global.
5. Merender H.264 + AAC MP4 1080 × 1920 dengan video utuh di atas latar blur. Klip tampil satu per satu saat selesai.

Jika satu segmen gagal, job gagal dan hasil tidak dinyatakan lengkap. Saat dilanjutkan, segmen yang sudah selesai tidak dianalisis ulang.

## Persyaratan

- Node.js 22 atau lebih baru (juga dipakai yt-dlp sebagai runtime JavaScript).
- FFmpeg dengan encoder `libx264` dan FFprobe.
- `yt-dlp[default]` versi 2026.12.12, termasuk `yt-dlp-ejs` (dipasang oleh Docker), hanya bila `ENABLE_PLATFORM_DOWNLOADS=1`. Instalasi lokal: `pip install "yt-dlp[default]==2026.12.12"`.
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

## Keterbatasan

- Tautan MP4 harus publik dan mendukung HTTP Range. Tautan bertanda tangan yang kedaluwarsa di tengah proses membuat job gagal.
- Dukungan URL YouTube di Gemini masih pratinjau: hanya video publik, dan paket gratis dibatasi 8 jam video YouTube per hari.
- Durasi video YouTube dibaca oleh pemutar YouTube di browser (atau diisi manual). Cakupan "seluruh video" bergantung pada angka itu.
- File yang dilampirkan untuk job YouTube hanya dicocokkan durasinya, bukan isinya.
- Antrean berjalan di satu proses; tanpa volume, job dan klip hilang saat redeploy.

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
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Model analisis dan pemeringkatan. |
| `ANALYSIS_CONCURRENCY` | `2` | Segmen yang dianalisis bersamaan (1–4). |
| `ENABLE_PLATFORM_DOWNLOADS` | mati | `1` mengaktifkan unduhan `yt-dlp` dari platform. |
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
- `POST /api/jobs` — JSON `{ "url", "maxClips", "durationSeconds" }`; `durationSeconds` wajib untuk YouTube.
- `POST /api/jobs/:id/source` — multipart field `video`: file asli untuk merender momen job YouTube.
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

`test/pipeline.test.js` memakai FFmpeg asli dan server HTTPS lokal dengan Gemini tiruan (perlu `ffmpeg`, `ffprobe`, `openssl`; `LONG_SECONDS` mengatur durasi video panjang).
