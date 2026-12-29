// Argumen dan penanganan error yt-dlp. Sengaja tidak memakai cookies atau
// mekanisme lain untuk melewati verifikasi bot, CAPTCHA, DRM, atau pembatasan akses.

// Sort "res:1080" memakai sisi terpendek video, sehingga video vertikal 1080×1920
// tetap dihitung 1080p. Jika tidak ada format ≤1080p, format terkecil di atasnya dipakai.
export const FORMAT_ARGS = Object.freeze([
  "--format", "bv*+ba/b",
  "--format-sort", "res:1080,acodec:aac"
]);

function commonArgs(proxyUrl, nodePath) {
  return [
    "--proxy", proxyUrl,
    "--no-playlist",
    "--ignore-config",
    "--no-color",
    // Pakai binary Node yang menjalankan server (yt-dlp mensyaratkan Node 22+).
    "--no-js-runtimes",
    "--js-runtimes", `node:${nodePath}`
  ];
}

export function metadataArgs({ proxyUrl, url, nodePath = process.execPath }) {
  return [
    ...commonArgs(proxyUrl, nodePath),
    // Format yang sama dengan unduhan agar perkiraan ukuran sesuai.
    ...FORMAT_ARGS,
    "--dump-single-json",
    "--skip-download",
    url
  ];
}

export function downloadArgs({ proxyUrl, url, outputTemplate, maxSourceGb, nodePath = process.execPath }) {
  return [
    ...commonArgs(proxyUrl, nodePath),
    ...FORMAT_ARGS,
    "--newline",
    "--progress",
    "--progress-template", "download:DL_PROGRESS:%(progress._percent_str)s",
    "--max-filesize", `${maxSourceGb}G`,
    "--merge-output-format", "mkv",
    "--output", outputTemplate,
    url
  ];
}

// Urutan penting: pola yang lebih spesifik lebih dulu.
const CAUSES = [
  [/confirm you(?:['’]re| are) not a bot/i,
    "YouTube meminta verifikasi bot untuk IP server ini, sehingga video tidak dapat diunduh. Coba lagi nanti atau unggah file videonya langsung."],
  [/confirm your age|age[- ]restricted/i, "Video dibatasi usia dan memerlukan login. Aplikasi tidak mendukung video yang dibatasi."],
  [/private video/i, "Video bersifat privat."],
  [/members[- ]only|join this channel/i, "Video khusus anggota channel."],
  [/\bDRM\b/i, "Video dilindungi DRM dan tidak dapat diunduh."],
  [/not (?:made this video )?available in your country|geo[- ]?restrict/i, "Video tidak tersedia di wilayah server."],
  [/video unavailable|has been removed/i, "Video tidak tersedia atau sudah dihapus."],
  [/HTTP Error 429|too many requests/i, "Platform membatasi permintaan dari server (HTTP 429). Coba lagi nanti."],
  [/HTTP Error 403/i, "Platform menolak unduhan (HTTP 403)."],
  [/requested format is not available/i, "Tidak ada format video yang dapat diunduh."]
];

export class YtDlpError extends Error {
  constructor(message, publicMessage) {
    super(message);
    this.name = "YtDlpError";
    this.publicMessage = publicMessage;
  }
}

// Membuang query string URL (bisa berisi token bertanda tangan).
export function redactUrls(text) {
  return text.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/gi, "$1?[redacted]");
}

export function ytDlpFailure(exitCode, stderr = "") {
  const lines = redactUrls(stderr).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const errors = lines.filter(line => line.startsWith("ERROR:"));
  const detail = (errors.length ? errors : lines.slice(-3)).join(" | ").slice(0, 1200) || "tanpa pesan error";
  const cause = CAUSES.find(([pattern]) => pattern.test(errors.join("\n")))?.[1];
  return new YtDlpError(
    `yt-dlp berhenti dengan kode ${exitCode}: ${detail}`,
    cause || `Video tidak dapat diunduh. ${detail.replace(/^ERROR:\s*/, "").slice(0, 300)}`
  );
}

export function ytDlpWarnings(stderr = "") {
  const lines = redactUrls(stderr).split(/\r?\n/).map(line => line.trim())
    .filter(line => /^(WARNING:|Deprecated Feature:)/.test(line));
  return [...new Set(lines)].slice(-10);
}
