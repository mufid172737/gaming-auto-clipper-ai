import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import ffmpeg from "fluent-ffmpeg";
import ffmpegPath from "ffmpeg-static";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const MAX_MB = Number(process.env.MAX_UPLOAD_MB || 500);
const UPLOAD_DIR = path.join(__dirname, "uploads");
const OUTPUT_DIR = path.join(__dirname, "outputs");

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
ffmpeg.setFfmpegPath(ffmpegPath);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".mp4";
    cb(null, `${crypto.randomUUID()}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = ["video/mp4", "video/webm", "video/quicktime", "video/x-matroska"].includes(file.mimetype);
    cb(ok ? null : new Error("Format video harus MP4, WEBM, MOV, atau MKV."), ok);
  }
});

app.use(express.static(path.join(__dirname, "public")));
app.use("/outputs", express.static(OUTPUT_DIR));
app.use(express.json());

const jobs = new Map();

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    ffmpegConfigured: Boolean(ffmpegPath)
  });
});

app.post("/api/upload", upload.single("video"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Pilih file video." });
  const id = path.parse(req.file.filename).name;
  jobs.set(id, {
    id, input: req.file.path, originalName: req.file.originalname,
    status: "uploaded", progress: 5, clips: [], error: null
  });
  res.status(201).json({ id, filename: req.file.originalname, size: req.file.size });
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job tidak ditemukan." });
  res.json({
    id: job.id, status: job.status, progress: job.progress,
    clips: job.clips, error: job.error
  });
});

app.post("/api/jobs/:id/process", async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job tidak ditemukan." });
  if (!process.env.GEMINI_API_KEY) {
    return res.status(400).json({ error: "GEMINI_API_KEY belum diatur. Isi file .env terlebih dahulu." });
  }
  if (job.status === "processing") return res.status(409).json({ error: "Video sedang diproses." });

  job.status = "processing";
  job.progress = 10;
  res.json({ message: "Analisis AI dimulai.", id: job.id });

  processVideo(job).catch(err => {
    job.status = "failed";
    job.error = err?.message || "Pemrosesan gagal.";
    console.error(err);
  });
});

async function processVideo(job) {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const uploaded = await ai.files.upload({
    file: job.input,
    config: { mimeType: mimeFromExt(path.extname(job.input)) }
  });

  // Wait for Gemini to finish processing the uploaded video.
  let remote = uploaded;
  for (let i = 0; i < 30 && remote.state === "PROCESSING"; i++) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    remote = await ai.files.get({ name: uploaded.name });
  }
  if (remote.state === "FAILED") throw new Error("Gemini gagal memproses video.");
  if (remote.state !== "ACTIVE") throw new Error("Pemrosesan video Gemini terlalu lama. Coba video lebih pendek.");

  job.progress = 35;
  const prompt = `Analisis video gameplay ini dan pilih maksimal 8 momen paling menarik untuk dijadikan klip pendek.
Cari: kill, clutch, comeback, team fight, kemenangan, kejadian lucu, atau momen intens.
Kembalikan HANYA JSON valid berbentuk:
{"clips":[{"start":12.5,"end":35.0,"title":"Clutch 1v3","reason":"Pertarungan intens dan kemenangan"}]}
Aturan:
- start dan end adalah detik dari awal video.
- Durasi setiap klip 12 sampai 45 detik.
- Jangan membuat timestamp di luar durasi video.
- Pilih momen yang jelas dan berbeda, hindari klip tumpang tindih.
- Jika tidak ada momen menarik, kembalikan {"clips":[]}.`;
  const result = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [
      { fileData: { fileUri: remote.uri, mimeType: remote.mimeType } },
      { text: prompt }
    ]
  });

  job.progress = 55;
  const raw = result.text || "";
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("AI tidak mengembalikan format daftar klip yang valid.");
  const parsed = JSON.parse(match[0]);
  const clips = Array.isArray(parsed.clips) ? parsed.clips.slice(0, 8) : [];
  if (!clips.length) {
    job.status = "completed";
    job.progress = 100;
    job.clips = [];
    return;
  }

  const duration = await getDuration(job.input);
  const valid = clips.map((clip, index) => {
    const start = Math.max(0, Number(clip.start));
    const end = Math.min(duration, Number(clip.end));
    return { start, end, title: String(clip.title || `Gaming moment ${index + 1}`), reason: String(clip.reason || "") };
  }).filter(c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start + 2);

  for (let i = 0; i < valid.length; i++) {
    const clip = valid[i];
    const filename = `${job.id}-clip-${String(i + 1).padStart(2, "0")}.mp4`;
    const output = path.join(OUTPUT_DIR, filename);
    await renderVerticalClip(job.input, output, clip.start, clip.end);
    job.clips.push({
      title: clip.title, reason: clip.reason,
      start: Number(clip.start.toFixed(1)), end: Number(clip.end.toFixed(1)),
      duration: Number((clip.end - clip.start).toFixed(1)),
      url: `/outputs/${filename}`
    });
    job.progress = 55 + Math.round(((i + 1) / valid.length) * 45);
  }
  job.status = "completed";
  job.progress = 100;
}

function mimeFromExt(ext) {
  return ({ ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska" })[ext] || "video/mp4";
}
function getDuration(input) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(input, (err, data) => err ? reject(err) : resolve(Number(data.format.duration || 0)));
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
      .outputOptions(["-preset veryfast", "-crf 23", "-movflags +faststart"])
      .format("mp4")
      .on("end", resolve)
      .on("error", reject)
      .save(output);
  });
}

app.use((err, _req, res, _next) => {
  res.status(400).json({ error: err.message || "Permintaan gagal." });
});

app.listen(PORT, () => console.log(`Gaming Auto Clipper AI aktif di port ${PORT}`));
