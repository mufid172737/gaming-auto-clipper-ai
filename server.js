import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import ffmpeg from "fluent-ffmpeg";
import ffmpegPath from "ffmpeg-static";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = positiveInteger(process.env.PORT, "PORT", 3000, 65535);
const MAX_UPLOAD_MB = positiveInteger(process.env.MAX_UPLOAD_MB, "MAX_UPLOAD_MB", 500, 2048);
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const UPLOAD_DIR = path.join(__dirname, "uploads");
const OUTPUT_DIR = path.join(__dirname, "outputs");
const PUBLIC_DIR = path.join(__dirname, "public");
const ALLOWED_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".mkv"]);
const ALLOWED_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
  "application/octet-stream"
]);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
if (!ffmpegPath) throw new Error("Binary FFmpeg tidak tersedia dari paket ffmpeg-static.");
ffmpeg.setFfmpegPath(ffmpegPath);
if (process.env.FFPROBE_PATH) ffmpeg.setFfprobePath(process.env.FFPROBE_PATH);

const storage = multer.diskStorage({
  destination: (_req, _file, callback) => callback(null, UPLOAD_DIR),
  filename: (_req, file, callback) => {
    callback(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    const valid = ALLOWED_EXTENSIONS.has(extension) && ALLOWED_MIME_TYPES.has(file.mimetype);
    callback(valid ? null : new Error("Format tidak didukung. Pilih video MP4, WEBM, MOV, atau MKV."), valid);
  }
});

const jobs = new Map();
const ai = () => new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

app.disable("x-powered-by");
app.use(express.static(PUBLIC_DIR, { index: "index.html", dotfiles: "deny" }));
app.use("/outputs", express.static(OUTPUT_DIR, { dotfiles: "deny", index: false, maxAge: "1h" }));
app.use(express.json({ limit: "16kb" }));

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    ffmpegConfigured: Boolean(ffmpegPath),
    maxUploadMb: MAX_UPLOAD_MB
  });
});

app.post("/api/upload", upload.single("video"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Pilih file video untuk diunggah." });
  const id = path.parse(req.file.filename).name;
  jobs.set(id, {
    id,
    input: req.file.path,
    originalName: req.file.originalname,
    status: "uploaded",
    progress: 5,
    clips: [],
    error: null,
    createdAt: Date.now()
  });
  res.status(201).json({ id, filename: req.file.originalname, size: req.file.size });
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job tidak ditemukan atau sudah kedaluwarsa." });
  res.json({ id: job.id, status: job.status, progress: job.progress, clips: job.clips, error: job.error });
});

app.post("/api/jobs/:id/process", async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job tidak ditemukan atau sudah kedaluwarsa." });
  if (job.status !== "uploaded") {
    return res.status(409).json({
      error: job.status === "processing" ? "Video ini sedang diproses." : "Video ini sudah pernah diproses."
    });
  }
  if (!process.env.GEMINI_API_KEY) {
    job.status = "failed";
    job.error = "Gemini belum dikonfigurasi. Atur GEMINI_API_KEY di environment server.";
    await removeFile(job.input);
    return res.status(503).json({ error: "Gemini belum dikonfigurasi. Atur GEMINI_API_KEY di environment server." });
  }

  job.status = "processing";
  job.progress = 10;
  res.json({ message: "Analisis AI dimulai.", id: job.id });
  processVideo(job).catch(error => {
    job.status = "failed";
    job.progress = 100;
    job.error = publicError(error);
    console.error(`Job ${job.id} gagal:`, error);
  });
});

async function processVideo(job) {
  let remoteFile;
  const analysisInput = path.extname(job.input).toLowerCase() === ".mkv"
    ? path.join(UPLOAD_DIR, `${job.id}-analysis.mp4`)
    : job.input;
  const generatedOutputs = [];
  try {
    const duration = await getDuration(job.input);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("Durasi video tidak dapat dibaca.");
    job.progress = 18;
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
    if (analysisInput !== job.input) await removeFile(analysisInput);
    if (remoteFile?.name) {
      try {
        await ai().files.delete({ name: remoteFile.name });
      } catch (error) {
        console.warn(`Tidak dapat menghapus file Gemini untuk job ${job.id}:`, error.message);
      }
    }
  }
}

function analysisPrompt(duration) {
  return `Analisis video gameplay ini. Durasi video tepat ${duration.toFixed(2)} detik. Pilih maksimal 8 momen yang paling menarik untuk klip pendek.
Deteksi momen kill, clutch, comeback, team fight, kemenangan, kejadian lucu, atau aksi intens.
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
    const boundedStart = Math.max(0, start);
    const boundedEnd = Math.min(duration, end);
    const length = boundedEnd - boundedStart;
    if (start >= duration || end <= 0 || length < 3 || length > 45) continue;
    valid.push({
      start: boundedStart,
      end: boundedEnd,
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
  const message = error instanceof Error ? error.message : "";
  if (/API key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(message)) {
    return "Akses Gemini ditolak. Periksa GEMINI_API_KEY dan izin API key.";
  }
  return message || "Pemrosesan video gagal. Coba lagi dengan file yang berbeda.";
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
  try {
    await fsp.unlink(file);
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`Tidak dapat menghapus file sementara ${path.basename(file)}:`, error.message);
  }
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
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: `Ukuran video melebihi batas ${MAX_UPLOAD_MB} MB.` });
  }
  res.status(400).json({ error: error.message || "Permintaan gagal. Periksa file lalu coba lagi." });
});

app.listen(PORT, () => console.log(`Gaming Auto Clipper AI aktif di port ${PORT}`));
