import express from "express";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import ffmpeg from "fluent-ffmpeg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = positiveInteger(process.env.PORT, "PORT", 3000, 65535);
const MAX_VIDEO_MB = positiveInteger(process.env.MAX_VIDEO_MB, "MAX_VIDEO_MB", 500, 2048);
const MAX_VIDEO_BYTES = MAX_VIDEO_MB * 1024 * 1024;
const MAX_VIDEO_DURATION_SECONDS = positiveInteger(
  process.env.MAX_VIDEO_DURATION_SECONDS,
  "MAX_VIDEO_DURATION_SECONDS",
  3600,
  21600
);
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const UPLOAD_DIR = path.join(__dirname, "uploads");
const OUTPUT_DIR = path.join(__dirname, "outputs");
const PUBLIC_DIR = path.join(__dirname, "public");
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".mkv"]);
const BLOCKED_IPV4S = new net.BlockList();
for (const subnet of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4]
]) BLOCKED_IPV4S.addSubnet(subnet[0], subnet[1], "ipv4");
const BLOCKED_IPV6S = new net.BlockList();
for (const subnet of [
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b:1::", 48], ["100::", 64],
  ["64:ff9b::", 96], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]
]) BLOCKED_IPV6S.addSubnet(subnet[0], subnet[1], "ipv6");

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
if (process.env.FFPROBE_PATH) ffmpeg.setFfprobePath(process.env.FFPROBE_PATH);

const jobs = new Map();
const ai = () => new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
app.locals.resolvePublicHost = resolvePublicHost;

app.disable("x-powered-by");
app.use(express.static(PUBLIC_DIR, { index: "index.html", dotfiles: "deny" }));
app.use("/outputs", express.static(OUTPUT_DIR, { dotfiles: "deny", index: false, maxAge: "1h" }));
app.use(express.json({ limit: "16kb" }));

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    ffmpegConfigured: true,
    maxVideoMb: MAX_VIDEO_MB,
    maxVideoDurationSeconds: MAX_VIDEO_DURATION_SECONDS
  });
});

app.post("/api/jobs", async (req, res, next) => {
  try {
    const url = await validateVideoUrl(req.body?.url, app.locals.resolvePublicHost);
    const id = crypto.randomUUID();
    jobs.set(id, {
      id,
      sourceURL: url.href,
      input: null,
      status: "queued",
      progress: 2,
      clips: [],
      error: null,
      createdAt: Date.now()
    });
    res.status(201).json({ id });
  } catch (error) {
    next(error);
  }
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job tidak ditemukan atau sudah kedaluwarsa." });
  res.json({ id: job.id, status: job.status, progress: job.progress, clips: job.clips, error: job.error });
});

app.post("/api/jobs/:id/process", async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job tidak ditemukan atau sudah kedaluwarsa." });
  if (job.status !== "queued") {
    return res.status(409).json({
      error: job.status === "processing" ? "Video ini sedang diproses." : "Video ini sudah pernah diproses."
    });
  }
  if (!process.env.GEMINI_API_KEY) {
    job.status = "failed";
    job.error = "Gemini belum dikonfigurasi. Atur GEMINI_API_KEY di environment server.";
    return res.status(503).json({ error: "Gemini belum dikonfigurasi. Atur GEMINI_API_KEY di environment server." });
  }

  job.status = "processing";
  job.progress = 5;
  res.json({ message: "Analisis AI dimulai.", id: job.id });
  processVideo(job).catch(error => {
    job.status = "failed";
    job.progress = 100;
    job.error = publicError(error);
    console.error(`Job ${job.id} gagal: ${safeErrorMessage(error)}`);
  });
});

async function processVideo(job) {
  let remoteFile;
  let analysisInput;
  let proxy;
  const generatedOutputs = [];
  try {
    proxy = await createSafeProxy();
    job.progress = 5;
    job.input = await downloadVideo(job, proxy.url);
    const duration = await getDuration(job.input);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("Durasi video tidak dapat dibaca.");
    if (duration > MAX_VIDEO_DURATION_SECONDS) {
      throw new Error(`Durasi video melebihi batas ${MAX_VIDEO_DURATION_SECONDS} detik.`);
    }
    job.progress = 18;
    analysisInput = path.extname(job.input).toLowerCase() === ".mkv"
      ? path.join(UPLOAD_DIR, `${job.id}-analysis.mp4`)
      : job.input;
    if (analysisInput !== job.input) {
      await transcodeForAnalysis(job.input, analysisInput);
    }

    const client = ai();
    remoteFile = await client.files.upload({
      file: analysisInput,
      config: { mimeType: mimeFromExt(path.extname(analysisInput)) }
    });
    if (!remoteFile.name) throw new Error("Gemini tidak mengembalikan identitas file video.");
    let remote = remoteFile;
    for (let attempt = 0; attempt < 60 && remote.state === "PROCESSING"; attempt++) {
      await delay(2000);
      remote = await client.files.get({ name: remoteFile.name });
    }
    if (remote.state === "FAILED") throw new Error("Gemini gagal membaca video. Pastikan file tidak rusak.");
    if (remote.state !== "ACTIVE" || !remote.uri || !remote.mimeType) {
      throw new Error("Analisis video terlalu lama. Coba unggah video yang lebih pendek.");
    }

    job.progress = 38;
    const result = await client.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        { fileData: { fileUri: remote.uri, mimeType: remote.mimeType } },
        { text: analysisPrompt(duration) }
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            clips: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  start: { type: "NUMBER" },
                  end: { type: "NUMBER" },
                  title: { type: "STRING" },
                  reason: { type: "STRING" }
                },
                required: ["start", "end", "title", "reason"]
              }
            }
          },
          required: ["clips"]
        }
      }
    });
    job.progress = 55;
    const clips = validateClips(parseClipResponse(result.text), duration);
    if (!clips.length) {
      job.status = "completed";
      job.progress = 100;
      return;
    }

    for (let index = 0; index < clips.length; index++) {
      const clip = clips[index];
      const filename = `${job.id}-clip-${String(index + 1).padStart(2, "0")}.mp4`;
      const output = path.join(OUTPUT_DIR, filename);
      generatedOutputs.push(output);
      await renderVerticalClip(job.input, output, clip.start, clip.end);
      job.clips.push({
        title: clip.title,
        reason: clip.reason,
        start: Number(clip.start.toFixed(1)),
        end: Number(clip.end.toFixed(1)),
        duration: Number((clip.end - clip.start).toFixed(1)),
        url: `/outputs/${filename}`
      });
      job.progress = 55 + Math.round(((index + 1) / clips.length) * 45);
    }
    job.status = "completed";
    job.progress = 100;
  } catch (error) {
    await Promise.all(generatedOutputs.map(removeFile));
    job.clips = [];
    throw error;
  } finally {
    await removeFile(job.input);
    if (analysisInput && analysisInput !== job.input) await removeFile(analysisInput);
    await removeJobInputs(job.id);
    if (proxy) await proxy.close();
    job.sourceURL = null;
    if (remoteFile?.name) {
      try {
        await ai().files.delete({ name: remoteFile.name });
      } catch (error) {
        console.warn(`Tidak dapat menghapus file Gemini untuk job ${job.id}: ${safeErrorMessage(error)}`);
      }
    }
  }
}

function analysisPrompt(duration) {
  return `Analisis video gameplay ini. Durasi video tepat ${duration.toFixed(2)} detik. Pilih maksimal 8 momen yang paling menarik untuk klip pendek.
Cari kill dan multi-kill, clutch, comeback, team fight, victory/kemenangan, momen lucu, dan aksi paling intens.
Kembalikan hanya JSON dengan bentuk {"clips":[{"start":12.5,"end":35,"title":"Clutch 1v3","reason":"Pertarungan intens"}]}.
Aturan:
- Timestamp berupa detik sejak awal video, start >= 0, dan end <= ${duration.toFixed(2)}.
- Durasi klip setidaknya 3 detik dan paling lama 45 detik.
- Pilih momen jelas yang tidak tumpang tindih.
- Jangan mengarang kejadian atau timestamp di luar video.
- Jika tidak ada momen menarik, kembalikan {"clips":[]}.`;
}

function parseClipResponse(text) {
  if (!text) throw new Error("Gemini tidak mengembalikan hasil analisis.");
  try {
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.clips)) throw new Error("Format daftar klip tidak valid.");
    return data.clips;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("Gemini mengembalikan format analisis yang tidak valid.");
    throw error;
  }
}

function validateClips(candidates, duration) {
  const valid = [];
  for (const [index, candidate] of candidates.entries()) {
    if (!candidate || typeof candidate !== "object") continue;
    const { start, end } = candidate;
    if (typeof start !== "number" || typeof end !== "number") continue;
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const length = end - start;
    if (start < 0 || end > duration || length < 3 || length > 45) continue;
    valid.push({
      start,
      end,
      title: safeText(candidate.title, `Gaming moment ${index + 1}`, 100),
      reason: safeText(candidate.reason, "", 240)
    });
  }

  valid.sort((first, second) => first.start - second.start);
  const nonOverlapping = [];
  for (const clip of valid) {
    if (nonOverlapping.length && clip.start < nonOverlapping.at(-1).end) continue;
    nonOverlapping.push(clip);
    if (nonOverlapping.length === 8) break;
  }
  return nonOverlapping;
}

function safeText(value, fallback, maxLength) {
  if (typeof value !== "string") return fallback;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength);
  return clean || fallback;
}

function mimeFromExt(ext) {
  return ({
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska"
  })[ext] || "application/octet-stream";
}

const PLATFORM_HOSTS = [
  "youtube.com", "youtu.be", "tiktok.com", "facebook.com", "fb.watch", "instagram.com",
  "twitch.tv", "x.com", "twitter.com"
];

async function validateVideoUrl(value, resolveHost = resolvePublicHost) {
  if (typeof value !== "string" || value.length > 4096) {
    throw new Error("Masukkan URL video yang valid.");
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("URL video tidak valid.");
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("Gunakan URL HTTPS publik tanpa kredensial atau port khusus.");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  const isPlatform = PLATFORM_HOSTS.some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
  const isDirectMp4 = /\.mp4$/i.test(url.pathname);
  if (!isPlatform && !isDirectMp4) {
    throw new Error("Tautan harus berasal dari platform video yang dikenal atau berakhiran .mp4.");
  }
  if (net.isIP(hostname)) throw new Error("URL dengan alamat IP langsung tidak diizinkan.");
  assertPublicAddresses(await resolveHost(hostname));
  return url;
}

async function resolvePublicHost(hostname) {
  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error("Host URL tidak dapat dijangkau atau tidak memiliki DNS publik.");
  }
  return assertPublicAddresses(addresses);
}

function assertPublicAddresses(addresses) {
  if (!Array.isArray(addresses) || !addresses.length || addresses.some(({ address, family }) =>
    net.isIP(address) !== family ||
    (family === 4 ? BLOCKED_IPV4S : BLOCKED_IPV6S).check(address, family === 4 ? "ipv4" : "ipv6")
  )) {
    throw new Error("URL ditolak karena host mengarah ke alamat IP privat atau nonpublik.");
  }
  return addresses;
}

function createSafeProxy() {
  return new Promise((resolve, reject) => {
    const server = createServer((_request, response) => {
      response.writeHead(403, { connection: "close" });
      response.end("Only validated HTTPS tunnels are allowed.");
    });
    server.on("connect", async (request, client, head) => {
      let destination;
      try {
        destination = new URL(`https://${request.url}`);
        if (destination.port && destination.port !== "443") throw new Error("Port is not allowed.");
        const addresses = await resolvePublicHost(destination.hostname);
        const address = addresses[0];
        const upstream = net.connect({ host: address.address, port: 443, family: address.family });
        upstream.setTimeout(30000, () => upstream.destroy());
        upstream.once("connect", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.once("error", () => client.destroy());
        client.once("error", () => upstream.destroy());
        client.once("close", () => upstream.destroy());
      } catch {
        client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      }
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done, fail) => server.close(error => error ? fail(error) : done()))
      });
    });
  });
}

async function downloadVideo(job, proxyURL) {
  const outputTemplate = path.join(UPLOAD_DIR, `${job.id}.%(ext)s`);
  const args = [
    "--ignore-config", "--no-playlist", "--no-warnings", "--newline",
    "--no-write-info-json", "--no-write-thumbnail", "--no-write-subs", "--no-write-auto-subs",
    "--max-filesize", `${MAX_VIDEO_MB}M`, "--match-filter", `duration <= ${MAX_VIDEO_DURATION_SECONDS}`,
    "--socket-timeout", "20", "--retries", "2", "--fragment-retries", "2",
    "--merge-output-format", "mp4", "--output", outputTemplate, "--proxy", proxyURL,
    job.sourceURL
  ];
  job.progress = 8;
  await new Promise((resolve, reject) => {
    const env = { ...process.env, NO_PROXY: "", no_proxy: "" };
    for (const name of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      delete env[name];
    }
    Object.assign(env, {
      HTTP_PROXY: proxyURL, http_proxy: proxyURL,
      HTTPS_PROXY: proxyURL, https_proxy: proxyURL,
      ALL_PROXY: proxyURL, all_proxy: proxyURL
    });
    const child = spawn("yt-dlp", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let settled = false;
    let forcedError;
    const checkSize = async () => {
      try {
        const files = await fsp.readdir(UPLOAD_DIR);
        for (const name of files.filter(name => name.startsWith(`${job.id}.`))) {
          const stat = await fsp.stat(path.join(UPLOAD_DIR, name));
          if (stat.size > MAX_VIDEO_BYTES) {
            forcedError = new Error(`Ukuran video melebihi batas ${MAX_VIDEO_MB} MB.`);
            child.kill("SIGKILL");
            return;
          }
        }
      } catch (error) {
        if (error.code !== "ENOENT") {
          forcedError = error;
          child.kill("SIGKILL");
        }
      }
    };
    const interval = setInterval(checkSize, 250);
    const timeout = setTimeout(() => {
      forcedError = new Error("Unduhan terlalu lama dan dihentikan. Coba tautan video yang lebih pendek.");
      child.kill("SIGKILL");
    }, 30 * 60 * 1000);
    const finish = error => {
      if (settled) return;
      settled = true;
      clearInterval(interval);
      clearTimeout(timeout);
      error ? reject(error) : resolve();
    };
    const captureProgress = data => {
      const progressMatch = data.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (progressMatch) {
        job.progress = Math.max(job.progress, Math.min(17, 8 + Number(progressMatch[1]) * 0.09));
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", captureProgress);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", data => {
      stderr = `${stderr}${data}`.slice(-4000);
      captureProgress(data);
    });
    child.once("error", error => finish(new Error(
      error.code === "ENOENT" ? "yt-dlp tidak tersedia pada server." : "Proses unduhan gagal dijalankan."
    )));
    child.once("close", code => {
      if (settled) return;
      if (forcedError) {
        finish(forcedError);
        return;
      }
      if (code !== 0) {
        const detail = /too large|maximum file size/i.test(stderr)
          ? `Ukuran video melebihi batas ${MAX_VIDEO_MB} MB.`
          : "yt-dlp gagal mengunduh video. Tautan mungkin privat, tidak didukung, dibatasi platform, atau kedaluwarsa.";
        finish(new Error(detail));
      } else {
        finish();
      }
    });
  });
  const downloaded = (await fsp.readdir(UPLOAD_DIR, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.startsWith(`${job.id}.`) &&
      VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map(entry => path.join(UPLOAD_DIR, entry.name));
  if (downloaded.length !== 1) {
    await Promise.all(downloaded.map(removeFile));
    throw new Error("Video tidak dapat diunduh dalam format yang didukung.");
  }
  const stat = await fsp.stat(downloaded[0]);
  if (stat.size > MAX_VIDEO_BYTES) {
    await removeFile(downloaded[0]);
    throw new Error(`Ukuran video melebihi batas ${MAX_VIDEO_MB} MB.`);
  }
  return downloaded[0];
}

function getDuration(input) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(input, (error, metadata) => {
      if (error) return reject(new Error("Tidak dapat membaca video. Pastikan FFprobe tersedia dan file valid."));
      resolve(Number(metadata.format?.duration));
    });
  });
}

function renderVerticalClip(input, output, start, end) {
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .setStartTime(start)
      .setDuration(end - start)
      .videoFilters("scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920")
      .videoCodec("libx264")
      .audioCodec("aac")
      .outputOptions(["-preset veryfast", "-crf 23", "-movflags +faststart", "-pix_fmt yuv420p"])
      .format("mp4")
      .on("end", resolve)
      .on("error", reject)
      .save(output);
  });
}

function transcodeForAnalysis(input, output) {
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .videoCodec("libx264")
      .audioCodec("aac")
      .outputOptions(["-preset veryfast", "-crf 25", "-movflags +faststart", "-map 0:v:0", "-map 0:a:0?"])
      .format("mp4")
      .on("end", resolve)
      .on("error", reject)
      .save(output);
  });
}

function publicError(error) {
  const message = safeErrorMessage(error);
  if (/API key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(message)) {
    return "Akses Gemini ditolak. Periksa GEMINI_API_KEY dan izin API key.";
  }
  return message || "Pemrosesan video gagal. Periksa tautan dan coba lagi.";
}

function safeErrorMessage(error) {
  const message = error instanceof Error ? error.message : "";
  const key = process.env.GEMINI_API_KEY;
  return key ? message.replaceAll(key, "[redacted]") : message;
}

function positiveInteger(value, name, fallback, maximum) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > maximum) {
    throw new Error(`${name} harus berupa bilangan bulat antara 1 dan ${maximum}.`);
  }
  return parsed;
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function removeFile(file) {
  if (!file) return;
  try {
    await fsp.unlink(file);
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`Tidak dapat menghapus file sementara ${path.basename(file)}:`, error.message);
  }
}

async function removeJobInputs(id) {
  const files = await fsp.readdir(UPLOAD_DIR, { withFileTypes: true });
  await Promise.all(files
    .filter(file => file.isFile() && file.name.startsWith(`${id}.`))
    .map(file => removeFile(path.join(UPLOAD_DIR, file.name))));
}

async function expireOldFiles() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.status === "processing" || now - job.createdAt < JOB_TTL_MS) continue;
    jobs.delete(id);
    await removeFile(job.input);
    await Promise.all(job.clips.map(clip => removeFile(path.join(OUTPUT_DIR, path.basename(clip.url)))));
  }
  for (const directory of [UPLOAD_DIR, OUTPUT_DIR]) {
    const files = await fsp.readdir(directory, { withFileTypes: true });
    await Promise.all(files.filter(file => file.isFile() && file.name !== ".gitkeep").map(async file => {
      const filePath = path.join(directory, file.name);
      try {
        const metadata = await fsp.stat(filePath);
        if (now - metadata.mtimeMs >= JOB_TTL_MS) await removeFile(filePath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }));
  }
}
expireOldFiles().catch(error => console.error("Pembersihan file lama gagal:", error));
const cleanupTimer = setInterval(() => {
  expireOldFiles().catch(error => console.error("Pembersihan file lama gagal:", error));
}, 60 * 60 * 1000);
cleanupTimer.unref();

app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  res.status(400).json({ error: error.message || "Permintaan gagal. Periksa file lalu coba lagi." });
});

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => console.log(`Gaming Auto Clipper AI aktif di port ${PORT}`));
}

export { app, validateClips, validateVideoUrl };
