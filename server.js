import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import ffmpegStaticPath from "ffmpeg-static";
import { createSafeEgressProxy } from "./lib/egress-proxy.js";
import {
  calculateProgress,
  mergeDuplicateCandidates,
  planSegments,
  retryableSegments,
  selectRankedCandidates,
  validateSegmentCandidates
} from "./lib/timeline.js";
import { validateVideoUrl } from "./lib/network.js";
import { YtDlpError, downloadArgs, metadataArgs, ytDlpFailure, ytDlpWarnings } from "./lib/ytdlp.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = positiveInteger(process.env.PORT, "PORT", 3000, 65535);
const MAX_UPLOAD_MB = positiveInteger(process.env.MAX_UPLOAD_MB, "MAX_UPLOAD_MB", 2048, 32768);
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const MAX_SOURCE_GB = positiveInteger(process.env.MAX_SOURCE_GB, "MAX_SOURCE_GB", 8, 512);
const MAX_SOURCE_BYTES = MAX_SOURCE_GB * 1024 ** 3;
const SEGMENT_SECONDS = positiveInteger(process.env.ANALYSIS_SEGMENT_SECONDS, "ANALYSIS_SEGMENT_SECONDS", 300, 1800);
const SEGMENT_OVERLAP_SECONDS = positiveInteger(process.env.ANALYSIS_OVERLAP_SECONDS, "ANALYSIS_OVERLAP_SECONDS", 30, 120);
const SAMPLE_FPS = positiveInteger(process.env.ANALYSIS_SAMPLE_FPS, "ANALYSIS_SAMPLE_FPS", 2, 4);
const MAX_CLIPS = positiveInteger(process.env.MAX_CLIPS, "MAX_CLIPS", 10, 20);
const MAX_REFINEMENTS_PER_SEGMENT = positiveInteger(process.env.MAX_REFINEMENTS_PER_SEGMENT, "MAX_REFINEMENTS_PER_SEGMENT", 2, 5);
const MAX_CONCURRENT_JOBS = positiveInteger(process.env.MAX_CONCURRENT_JOBS, "MAX_CONCURRENT_JOBS", 1, 4);
const DOWNLOAD_TIMEOUT_MS = positiveInteger(process.env.SOURCE_DOWNLOAD_TIMEOUT_MINUTES, "SOURCE_DOWNLOAD_TIMEOUT_MINUTES", 360, 720) * 60 * 1000;
const MIN_CLIP_SCORE = boundedNumber(process.env.MIN_CLIP_SCORE, "MIN_CLIP_SCORE", 55, 0, 100);
const JOB_TTL_MS = positiveInteger(process.env.JOB_TTL_HOURS, "JOB_TTL_HOURS", 72, 720) * 60 * 60 * 1000;
const UPLOAD_DIR = path.join(ROOT, "uploads");
const TEMP_DIR = path.join(UPLOAD_DIR, "tmp");
const JOB_DIR = path.join(UPLOAD_DIR, "jobs");
const OUTPUT_DIR = path.join(ROOT, "outputs");
const PUBLIC_DIR = path.join(ROOT, "public");
const ALLOWED_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".mkv"]);
const ALLOWED_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
  "application/octet-stream"
]);
const FFMPEG_PATH = process.env.FFMPEG_PATH || ffmpegStaticPath;
const FFPROBE_PATH = process.env.FFPROBE_PATH || "ffprobe";
const YT_DLP_PATH = process.env.YT_DLP_PATH || "yt-dlp";

class InputError extends Error {}

if (SEGMENT_SECONDS < 60) {
  throw new Error("ANALYSIS_SEGMENT_SECONDS harus minimal 60 detik.");
}
if (SEGMENT_OVERLAP_SECONDS >= SEGMENT_SECONDS / 2) {
  throw new Error("ANALYSIS_OVERLAP_SECONDS harus kurang dari setengah ANALYSIS_SEGMENT_SECONDS.");
}
if (!FFMPEG_PATH) throw new Error("Binary FFmpeg tidak ditemukan. Atur FFMPEG_PATH atau gunakan ffmpeg-static.");
for (const directory of [UPLOAD_DIR, TEMP_DIR, JOB_DIR, OUTPUT_DIR]) fs.mkdirSync(directory, { recursive: true });

const jobs = new Map();
const queue = [];
let activeJobs = 0;
let cleanupRunning = false;
let aiClient;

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
    callback(valid ? null : new InputError("Format tidak didukung. Pilih video MP4, WEBM, MOV, atau MKV."), valid);
  }
});

app.disable("x-powered-by");
app.use(express.static(PUBLIC_DIR, { index: "index.html", dotfiles: "deny" }));
app.use("/outputs", express.static(OUTPUT_DIR, { dotfiles: "deny", index: false, maxAge: "1h" }));
app.use(express.json({ limit: "16kb" }));
app.locals.resolvePublicHost = undefined;

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    ffmpegConfigured: Boolean(FFMPEG_PATH),
    ytDlpConfigured: ytDlpAvailable,
    maxUploadMb: MAX_UPLOAD_MB,
    maxVideoMb: MAX_UPLOAD_MB,
    maxSourceGb: MAX_SOURCE_GB,
    segmentSeconds: SEGMENT_SECONDS,
    segmentOverlapSeconds: SEGMENT_OVERLAP_SECONDS,
    sampleFps: SAMPLE_FPS,
    maxClips: MAX_CLIPS
  });
});

app.post("/api/upload", upload.single("video"), async (req, res, next) => {
  let job;
  try {
    if (!req.file) return res.status(400).json({ error: "Pilih file video untuk diunggah." });
    job = createJob({
      sourcePath: req.file.path,
      sourceName: safeText(req.file.originalname, "Gameplay"),
      maxClips: requestedClipCount(req.body?.maxClips)
    });
    await saveJob(job);
    res.status(201).json({ id: job.id, filename: job.sourceName, size: req.file.size });
  } catch (error) {
    if (req.file?.path) await removeFile(req.file.path);
    if (job) jobs.delete(job.id);
    next(error);
  }
});

app.post("/api/jobs", async (req, res, next) => {
  let job;
  try {
    let validated;
    try {
      validated = await validateVideoUrl(req.body?.url, app.locals.resolvePublicHost);
    } catch (error) {
      return res.status(400).json({ error: error.message || "URL video tidak valid." });
    }
    job = createJob({
      sourceUrl: validated.url,
      sourceName: validated.videoId ? `YouTube ${validated.videoId}` : validated.host,
      maxClips: requestedClipCount(req.body?.maxClips)
    });
    await saveJob(job);
    res.status(201).json({ id: job.id, filename: job.sourceName });
  } catch (error) {
    if (job) jobs.delete(job.id);
    next(error);
  }
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job tidak ditemukan atau sudah kedaluwarsa." });
  res.json(publicJob(job));
});

app.post("/api/jobs/:id/process", async (req, res, next) => {
  try {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Job tidak ditemukan atau sudah kedaluwarsa." });
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "Gemini belum dikonfigurasi. Atur GEMINI_API_KEY di environment server." });
    }
    if (job.status === "processing" || job.status === "queued") {
      return res.status(409).json({ error: "Pekerjaan ini sudah berada dalam antrean atau sedang diproses." });
    }
    if (job.status === "completed") return res.status(409).json({ error: "Pekerjaan ini sudah selesai." });
    if (!job.sourceUrl && (!job.sourcePath || !(await fileExists(job.sourcePath)))) {
      return res.status(410).json({ error: "File sumber tidak lagi tersedia. Unggah video kembali." });
    }

    job.status = "queued";
    job.error = null;
    await saveJob(job);
    queue.push(job.id);
    res.status(202).json({ id: job.id, status: job.status });
    pumpQueue();
  } catch (error) {
    next(error);
  }
});

function createJob({ sourcePath = null, sourceUrl = null, sourceName, maxClips }) {
  const job = {
    id: crypto.randomUUID(),
    sourcePath,
    sourceUrl,
    sourceName,
    status: "uploaded",
    stage: sourceUrl ? "validating" : "metadata",
    progress: 0,
    downloadPercent: 0,
    maxClips,
    sourceDuration: null,
    metadataProbed: false,
    segments: [],
    candidates: [],
    selectedClips: [],
    rankingComplete: false,
    renderedCount: 0,
    clips: [],
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  jobs.set(job.id, job);
  return job;
}

function publicJob(job) {
  const segments = job.segments || [];
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    progress: calculateProgress(job),
    downloadPercent: job.downloadPercent,
    sourceDuration: job.sourceDuration,
    segments: segments.map(({ index, start, end, status, candidateCount, error }) => ({
      index, start, end, status, candidateCount, error
    })),
    completedSegments: segments.filter(segment => segment.status === "completed").length,
    totalSegments: segments.length,
    candidateCount: job.candidates?.length || 0,
    clips: job.clips,
    error: job.error,
    maxClips: job.maxClips
  };
}

function pumpQueue() {
  while (activeJobs < MAX_CONCURRENT_JOBS && queue.length) {
    const id = queue.shift();
    const job = jobs.get(id);
    if (!job || job.status !== "queued") continue;
    activeJobs++;
    job.status = "processing";
    saveJob(job)
      .then(() => processJob(job))
      .then(async () => {
        job.status = "completed";
        job.stage = "completed";
        job.progress = 100;
        job.error = null;
        await saveJob(job);
        if (job.sourcePath) await removeFile(job.sourcePath);
        job.sourcePath = null;
        await saveJob(job);
      })
      .catch(async error => {
        job.status = "failed";
        job.error = publicError(error);
        for (const segment of job.segments) {
          if (segment.status === "processing") {
            segment.status = "failed";
            segment.error = job.error;
          }
        }
        console.error(`Job ${job.id} gagal pada tahap ${job.stage}: ${safeErrorMessage(error)}`);
        await saveJob(job).catch(saveError => console.error(`Tidak dapat menyimpan job ${job.id}: ${safeErrorMessage(saveError)}`));
      })
      .finally(() => {
        activeJobs--;
        pumpQueue();
      });
  }
}

async function processJob(job) {
  if (job.sourceUrl && !job.sourcePath) await downloadRemoteSource(job);
  if (!job.sourcePath || !(await fileExists(job.sourcePath))) {
    throw new Error("Video sumber tidak ditemukan. Job tidak dapat dilanjutkan.");
  }

  if (!job.metadataProbed) {
    job.stage = "metadata";
    await saveJob(job);
    const metadata = await probeMedia(job.sourcePath);
    if (!Number.isFinite(metadata.duration) || metadata.duration <= 0) {
      throw new Error("Durasi video tidak dapat dibaca. Pastikan FFprobe tersedia dan file valid.");
    }
    job.sourceDuration = metadata.duration;
    job.metadataProbed = true;
    job.sourceMetadata = {
      width: metadata.width,
      height: metadata.height,
      hasAudio: metadata.hasAudio
    };
  }

  if (!job.segments.length) {
    job.segments = planSegments(job.sourceDuration, SEGMENT_SECONDS, SEGMENT_OVERLAP_SECONDS);
  }
  job.stage = "analyzing";
  await saveJob(job);

  const pending = retryableSegments(job.segments);
  for (const segment of pending) {
    segment.status = "processing";
    segment.error = null;
    await saveJob(job);
    try {
      const candidates = await analyzeSegment(job, segment);
      job.candidates = [
        ...job.candidates.filter(candidate => candidate.segmentIndex !== segment.index),
        ...candidates
      ];
      segment.candidateCount = candidates.length;
      segment.status = "completed";
      await saveJob(job);
    } catch (error) {
      segment.status = "failed";
      segment.error = publicError(error);
      await saveJob(job);
      throw error;
    }
  }

  if (job.segments.some(segment => segment.status !== "completed")) {
    throw new Error("Analisis tidak lengkap. Segmen yang gagal harus dilanjutkan sebelum memilih klip.");
  }

  if (!job.rankingComplete) {
    job.stage = "ranking";
    await saveJob(job);
    const merged = mergeDuplicateCandidates(job.candidates);
    job.candidates = merged;
    const ranked = merged.length ? await rankCandidates(merged, job.maxClips) : [];
    job.stage = "selecting";
    await saveJob(job);
    job.selectedClips = selectRankedCandidates(ranked, merged, job.maxClips, MIN_CLIP_SCORE);
    job.rankingComplete = true;
    job.renderedCount = 0;
    await saveJob(job);
  }

  job.stage = "rendering";
  await saveJob(job);
  for (const candidate of job.selectedClips) {
    const filename = `${job.id}-${candidate.id}.mp4`;
    const output = path.join(OUTPUT_DIR, filename);
    const existing = job.clips.find(clip => clip.id === candidate.id);
    if (existing && await isValidRenderedClip(output)) continue;

    await removeFile(output);
    await renderVerticalClip(job.sourcePath, output, candidate, job.sourceMetadata.hasAudio);
    const clipMetadata = await probeMedia(output);
    if (clipMetadata.width !== 1080 || clipMetadata.height !== 1920 ||
      clipMetadata.videoCodec !== "h264" || clipMetadata.audioCodec !== "aac") {
      await removeFile(output);
      throw new Error("Klip hasil render tidak memenuhi format MP4 vertikal 1080 × 1920, H.264, AAC.");
    }
    const clip = {
      id: candidate.id,
      title: candidate.title,
      category: candidate.category,
      reason: candidate.reason,
      score: candidate.score,
      scores: candidate.scores,
      start: roundSeconds(candidate.start),
      end: roundSeconds(candidate.end),
      duration: roundSeconds(candidate.end - candidate.start),
      url: `/outputs/${filename}`
    };
    job.clips = [...job.clips.filter(item => item.id !== clip.id), clip];
    job.renderedCount = job.clips.length;
    await saveJob(job);
  }
}

async function downloadRemoteSource(job) {
  job.stage = "validating";
  await saveJob(job);
  const validated = await validateVideoUrl(job.sourceUrl, app.locals.resolvePublicHost);
  job.sourceUrl = validated.url;
  const proxy = await createSafeEgressProxy();
  try {
    const metadataResult = await runYtDlp(
      metadataArgs({ proxyUrl: proxy.url, url: validated.url }),
      { timeoutMs: 120_000, maxOutputBytes: 8 * 1024 * 1024 }
    );
    let metadata;
    try {
      metadata = JSON.parse(metadataResult.stdout);
    } catch {
      throw new Error("yt-dlp tidak dapat membaca metadata video.");
    }
    if (metadata.is_live || !Number.isFinite(Number(metadata.duration)) || Number(metadata.duration) <= 0) {
      throw new Error("Pilih VOD atau rekaman live yang sudah selesai dipublikasikan, bukan live yang sedang berlangsung.");
    }
    const estimatedSize = Number(metadata.filesize) || Number(metadata.filesize_approx) || 0;
    if (estimatedSize > MAX_SOURCE_BYTES) {
      throw new Error(`Perkiraan ukuran sumber melebihi batas konfigurasi ${MAX_SOURCE_GB} GB.`);
    }
    const prefix = path.join(UPLOAD_DIR, `${job.id}-source`);
    const existing = (await fsp.readdir(UPLOAD_DIR))
      .filter(name => name.startsWith(`${job.id}-source.`) && !name.endsWith(".part"))
      .sort();
    for (const name of existing) {
      const filepath = path.join(UPLOAD_DIR, name);
      const stat = await fsp.stat(filepath);
      if (stat.size > MAX_SOURCE_BYTES) {
        await removeFile(filepath);
        continue;
      }
      try {
        const probe = await probeMedia(filepath);
        if (Math.abs(probe.duration - Number(metadata.duration)) <= Math.max(2, Number(metadata.duration) * 0.001)) {
          job.sourcePath = filepath;
          job.sourceName = safeText(metadata.title, job.sourceName);
          job.stage = "metadata";
          job.downloadPercent = 100;
          await saveJob(job);
          return;
        }
      } catch {
        await removeFile(filepath);
      }
    }

    job.sourceName = safeText(metadata.title, job.sourceName);
    job.stage = "downloading";
    job.downloadPercent = 0;
    await saveJob(job);

    for (const name of await fsp.readdir(UPLOAD_DIR)) {
      if (name.startsWith(`${job.id}-source.`)) await removeFile(path.join(UPLOAD_DIR, name));
    }
    const args = downloadArgs({
      proxyUrl: proxy.url,
      url: validated.url,
      outputTemplate: `${prefix}.%(ext)s`,
      maxSourceGb: MAX_SOURCE_GB
    });
    let downloadOutput = "";
    await runYtDlp(args, {
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      maxOutputBytes: 1024 * 1024,
      captureOutput: false,
      fileSizeLimit: {
        directory: UPLOAD_DIR,
        prefix: `${job.id}-source.`,
        bytes: MAX_SOURCE_BYTES
      },
      onOutput: chunk => {
        downloadOutput = (downloadOutput + chunk.toString()).slice(-2048);
        const matches = [...downloadOutput.matchAll(/DL_PROGRESS:\s*([\d.]+)%/g)];
        const match = matches.at(-1);
        if (!match) return;
        const next = Math.max(0, Math.min(100, Number(match[1])));
        if (next - job.downloadPercent >= 2 || next === 100) {
          job.downloadPercent = next;
          void saveJob(job).catch(error => console.error(`Tidak dapat menyimpan progres job ${job.id}:`, safeErrorMessage(error)));
        }
      }
    });

    const files = (await fsp.readdir(UPLOAD_DIR))
      .filter(name => name.startsWith(`${job.id}-source.`) && !name.endsWith(".part"))
      .sort();
    if (!files.length) throw new Error("yt-dlp selesai tanpa menghasilkan file video.");
    const downloaded = path.join(UPLOAD_DIR, files[0]);
    const stat = await fsp.stat(downloaded);
    if (stat.size > MAX_SOURCE_BYTES) {
      await removeFile(downloaded);
      throw new Error(`Video yang diunduh melebihi batas konfigurasi ${MAX_SOURCE_GB} GB.`);
    }
    job.sourcePath = downloaded;
    job.downloadPercent = 100;
    job.stage = "metadata";
    await saveJob(job);
  } finally {
    await proxy.close();
  }
}

async function analyzeSegment(job, segment) {
  const segmentPath = path.join(TEMP_DIR, `${job.id}-segment-${segment.index}.mp4`);
  await removeFile(segmentPath);
  try {
    await extractAnalysisClip(job.sourcePath, segmentPath, segment.start, segment.end, SAMPLE_FPS);
    const firstPass = await analyzeMediaFile(
      segmentPath,
      segment.start,
      segment.end,
      job.sourceDuration,
      "scan",
      SAMPLE_FPS
    );
    const segmentBounds = { start: segment.start, end: segment.end };
    let candidates = validateSegmentCandidates(firstPass, segmentBounds, job.sourceDuration, `s${segment.index}`);
    candidates = candidates.map(candidate => ({ ...candidate, segmentIndex: segment.index }));

    const refinementTargets = candidates
      .filter(candidate => candidate.score >= MIN_CLIP_SCORE)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_REFINEMENTS_PER_SEGMENT);
    for (const candidate of refinementTargets) {
      const refined = await refineCandidate(job, candidate, segment);
      if (!refined) continue;
      Object.assign(candidate, refined, {
        id: candidate.id,
        segmentIndex: segment.index
      });
    }
    return candidates;
  } finally {
    await removeFile(segmentPath);
  }
}

async function refineCandidate(job, candidate, segment) {
  const windowStart = Math.max(segment.start, candidate.start - 10);
  const windowEnd = Math.min(segment.end, candidate.end + 10);
  if (windowEnd - windowStart < 3) return null;
  const focusedPath = path.join(TEMP_DIR, `${job.id}-refine-${candidate.id}.mp4`);
  await removeFile(focusedPath);
  try {
    const denseFps = Math.min(4, SAMPLE_FPS * 2);
    await extractAnalysisClip(job.sourcePath, focusedPath, windowStart, windowEnd, denseFps);
    const refinedCandidates = await analyzeMediaFile(
      focusedPath,
      windowStart,
      windowEnd,
      job.sourceDuration,
      "refine",
      denseFps
    );
    const mapped = validateSegmentCandidates(
      refinedCandidates,
      { start: windowStart, end: windowEnd },
      job.sourceDuration,
      `${candidate.id}-r`
    );
    return mapped.sort((a, b) => overlapDistance(a, candidate) - overlapDistance(b, candidate))[0] || null;
  } finally {
    await removeFile(focusedPath);
  }
}

async function analyzeMediaFile(file, sourceStart, sourceEnd, videoDuration, mode, sampleFps) {
  const client = getAiClient();
  let remoteFile;
  try {
    remoteFile = await retryGemini(() => client.files.upload({
      file,
      config: { mimeType: "video/mp4" }
    }));
    if (!remoteFile.name) throw new Error("Gemini tidak mengembalikan identitas file segmen.");
    let remote = remoteFile;
    for (let attempt = 0; attempt < 120 && remote.state === "PROCESSING"; attempt++) {
      await delay(Math.min(5000, 1000 + attempt * 50));
      remote = await retryGemini(() => client.files.get({ name: remoteFile.name }));
    }
    if (remote.state === "FAILED") throw new Error("Gemini gagal membaca segmen video.");
    if (remote.state !== "ACTIVE" || !remote.uri || !remote.mimeType) {
      throw new Error("Gemini terlalu lama memproses segmen. Segmen ini dapat dicoba kembali.");
    }

    const result = await retryGemini(() => client.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        { fileData: { fileUri: remote.uri, mimeType: remote.mimeType } },
        { text: analysisPrompt(sourceEnd - sourceStart, videoDuration, mode, sampleFps) }
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: candidateSchema()
      }
    }));
    return parseCandidates(result.text);
  } finally {
    if (remoteFile?.name) {
      try {
        await client.files.delete({ name: remoteFile.name });
      } catch (error) {
        console.warn("Tidak dapat menghapus file sementara Gemini:", safeErrorMessage(error));
      }
    }
  }
}

async function rankCandidates(candidates, maxClips) {
  const client = getAiClient();
  const compact = candidates.map(({ id, start, end, title, category, reason, scores, score }) => ({
    id, start: roundSeconds(start), end: roundSeconds(end), title, category, reason, scores, score
  }));
  const result = await retryGemini(() => client.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [{
      text: `Bandingkan SEMUA ${compact.length} kandidat berikut sebagai satu daftar global dari seluruh rekaman gameplay. Jangan memprioritaskan kandidat yang ditemukan lebih dulu atau belakangan.
Pilih maksimal ${maxClips} momen paling menarik untuk Shorts, TikTok, atau Reels. Utamakan skor kualitas gabungan, aksi dan tingkat kesulitan, kejelasan, payoff, daya tarik penonton, konteks mandiri, serta kualitas audio/visual. Gabungkan momen yang memang satu rangkaian, tetapi hindari duplikasi timestamp. Jangan memilih kandidat dengan skor akhir di bawah ${MIN_CLIP_SCORE}; bila tidak ada yang cukup kuat, kembalikan daftar kosong.
Berikan judul akurat yang tidak mengarang, kategori sesuai game, skor final 0–100, dan alasan spesifik berdasarkan detail kandidat.
Balas hanya dengan JSON { "selections": [ { "id": "id kandidat", "score": 90, "title": "judul", "category": "Clutch", "reason": "alasan" } ] }.
Daftar kandidat lengkap: ${JSON.stringify(compact)}`
    }],
    config: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          selections: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                id: { type: "STRING" },
                score: { type: "NUMBER" },
                title: { type: "STRING" },
                category: { type: "STRING" },
                reason: { type: "STRING" }
              },
              required: ["id", "score", "title", "category", "reason"]
            }
          }
        },
        required: ["selections"]
      }
    }
  }));
  const parsed = parseJson(result.text, "Gemini mengembalikan peringkat kandidat yang tidak valid.");
  if (!Array.isArray(parsed.selections)) throw new Error("Gemini tidak mengembalikan daftar peringkat.");
  return parsed.selections;
}

function analysisPrompt(segmentDuration, videoDuration, mode, sampleFps) {
  const task = mode === "refine"
    ? "Periksa ulang momen intens dalam cuplikan fokus ini. Perbaiki batas waktu mulai/akhir agar konteks, aksi puncak, dan hasil akhirnya utuh. Jangan membuat timestamp."
    : "Temukan semua kandidat gameplay menarik yang terlihat atau terdengar pada segmen ini. Pindai seluruh durasi segmen, bukan hanya bagian awal atau akhir.";
  return `Kamu adalah editor gameplay profesional. ${task}
Segmen ini berdurasi ${segmentDuration.toFixed(2)} detik; seluruh rekaman sumber berdurasi ${videoDuration.toFixed(2)} detik. Video visual disampling ${sampleFps} frame/detik dan audio segmen disertakan.
Deteksi kill, double/triple/multi/penta kill atau savage bila konteks game relevan, clutch, comeback, team fight, skill luar biasa, kemenangan/kekalahan dramatis, kesalahan fatal, momen lucu/mengejutkan, reaksi emosional, dan ketegangan. Kenali genre/game dari konteks; jangan mengasumsikan semua game memiliki indikator yang sama. Pertimbangkan aksi visual sekaligus ucapan, suara permainan, dan reaksi audio.
Kembalikan kandidat dengan waktu relatif terhadap awal SEGMEN. Sertakan konteks secukupnya sebelum aksi, klimaks, dan hasil; hindari intro kosong. Durasi tiap kandidat 3–180 detik dan tidak boleh keluar dari segmen. Satukan rangkaian aksi yang jelas menjadi satu kandidat.
Berikan skor integer 0–100 untuk tiap dimensi: actionIntensity, difficultyUniqueness, eventClarity, tensionPayoff, audienceAppeal, contextIndependence, visualAudioQuality. Nilai kandidat secara substantif; jangan membuat skor tinggi untuk adegan biasa. Masukkan maksimal 8 kandidat paling kuat di segmen ini. Jika tidak ada momen yang jelas, kembalikan {"candidates":[]}.
Balas hanya JSON dengan bentuk {"candidates":[{"start":10.5,"end":34,"title":"Clutch 1v3","category":"Clutch","reason":"Bertahan sendiri lalu menang pada duel terakhir","scores":{"actionIntensity":85,"difficultyUniqueness":90,"eventClarity":92,"tensionPayoff":88,"audienceAppeal":90,"contextIndependence":80,"visualAudioQuality":85}}]}.`;
}

function candidateSchema() {
  return {
    type: "OBJECT",
    properties: {
      candidates: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            start: { type: "NUMBER" },
            end: { type: "NUMBER" },
            title: { type: "STRING" },
            category: { type: "STRING" },
            reason: { type: "STRING" },
            scores: {
              type: "OBJECT",
              properties: {
                actionIntensity: { type: "NUMBER" },
                difficultyUniqueness: { type: "NUMBER" },
                eventClarity: { type: "NUMBER" },
                tensionPayoff: { type: "NUMBER" },
                audienceAppeal: { type: "NUMBER" },
                contextIndependence: { type: "NUMBER" },
                visualAudioQuality: { type: "NUMBER" }
              },
              required: [
                "actionIntensity", "difficultyUniqueness", "eventClarity", "tensionPayoff",
                "audienceAppeal", "contextIndependence", "visualAudioQuality"
              ]
            }
          },
          required: ["start", "end", "title", "category", "reason", "scores"]
        }
      }
    },
    required: ["candidates"]
  };
}

function parseCandidates(text) {
  const parsed = parseJson(text, "Gemini mengembalikan hasil analisis yang tidak valid.");
  if (!Array.isArray(parsed.candidates)) throw new Error("Gemini tidak mengembalikan daftar kandidat.");
  return parsed.candidates;
}

function parseJson(text, errorMessage) {
  if (!text) throw new Error(errorMessage);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(errorMessage);
  }
}

function extractAnalysisClip(input, output, start, end, fps) {
  const args = [
    "-hide_banner", "-loglevel", "error", "-ss", String(start), "-i", input,
    "-t", String(end - start), "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `fps=${fps},scale=768:768:force_original_aspect_ratio=decrease`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
    "-c:a", "aac", "-b:a", "48k", "-ar", "16000", "-ac", "1",
    "-threads", "1", "-movflags", "+faststart", "-y", output
  ];
  return runCommand(FFMPEG_PATH, args, { timeoutMs: 30 * 60 * 1000, maxOutputBytes: 64 * 1024 }).then(() => undefined);
}

async function probeMedia(input) {
  const result = await runCommand(FFPROBE_PATH, [
    "-v", "error",
    "-show_entries", "format=duration:stream=codec_type,codec_name,width,height",
    "-of", "json", input
  ], { timeoutMs: 30_000, maxOutputBytes: 256 * 1024 });
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    throw new Error("FFprobe mengembalikan metadata media yang tidak valid.");
  }
  const streams = data.streams || [];
  const video = streams.find(stream => stream.codec_type === "video");
  const audio = streams.find(stream => stream.codec_type === "audio");
  if (!video) throw new Error("File tidak memiliki video yang dapat diproses.");
  return {
    duration: Number(data.format?.duration),
    width: Number(video?.width || 0),
    height: Number(video?.height || 0),
    videoCodec: video?.codec_name,
    audioCodec: audio?.codec_name,
    hasAudio: Boolean(audio)
  };
}

async function renderVerticalClip(input, output, candidate, hasAudio) {
  const filters = "[0:v]split=2[bg][fg];[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:12[background];[fg]scale=1080:1920:force_original_aspect_ratio=decrease[foreground];[background][foreground]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[outv]";
  const args = [
    "-hide_banner", "-loglevel", "error", "-ss", String(candidate.start), "-i", input
  ];
  if (!hasAudio) {
    args.push("-f", "lavfi", "-t", String(candidate.end - candidate.start), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
  }
  args.push(
    "-t", String(candidate.end - candidate.start),
    "-filter_complex", filters,
    "-map", "[outv]",
    "-map", hasAudio ? "0:a:0?" : "1:a:0",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
    "-c:a", "aac", "-b:a", "192k",
    "-af", "aresample=async=1:first_pts=0,apad",
    "-shortest", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", "-threads", "2",
    "-f", "mp4", "-y", output
  );
  await runCommand(FFMPEG_PATH, args, { timeoutMs: 60 * 60 * 1000, maxOutputBytes: 128 * 1024 });
}

async function isValidRenderedClip(file) {
  if (!(await fileExists(file))) return false;
  try {
    const media = await probeMedia(file);
    return media.width === 1080 && media.height === 1920 && media.videoCodec === "h264" && media.audioCodec === "aac";
  } catch {
    return false;
  }
}

async function retryGemini(operation, retries = 4) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= retries || !isRetryableGeminiError(error)) throw error;
      const retryHeader = error.headers?.get?.("retry-after") || error.headers?.["retry-after"];
      const retryAfter = Number(retryHeader || 0);
      await delay(Math.min(60_000, retryAfter > 0 ? retryAfter * 1000 : 1500 * (2 ** attempt)));
    }
  }
}

function isRetryableGeminiError(error) {
  const status = Number(error.status || error.statusCode || error.code);
  const code = String(error.code || error.status || "");
  return status === 408 || status === 429 || status >= 500 ||
    /RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL/i.test(code);
}

function getAiClient() {
  if (!process.env.GEMINI_API_KEY) throw new Error("Gemini belum dikonfigurasi. Atur GEMINI_API_KEY di environment server.");
  aiClient ||= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return aiClient;
}

function runCommand(command, args, {
  timeoutMs,
  maxOutputBytes,
  onOutput,
  captureOutput = true,
  fileSizeLimit
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env: {
        ...process.env,
        HTTP_PROXY: "",
        HTTPS_PROXY: "",
        ALL_PROXY: "",
        NO_PROXY: "",
        http_proxy: "",
        https_proxy: "",
        all_proxy: "",
        no_proxy: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    let abortError = null;
    let killTimer;
    let checkingFiles = false;
    const abort = error => {
      if (settled || abortError) return;
      abortError = error;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
      killTimer.unref();
    };
    const timeout = setTimeout(() => {
      abort(new Error("Operasi video melewati batas waktu konfigurasi."));
    }, timeoutMs);
    timeout.unref();
    const sizeMonitor = fileSizeLimit && setInterval(async () => {
      if (checkingFiles || settled || abortError) return;
      checkingFiles = true;
      try {
        let totalBytes = 0;
        for (const name of await fsp.readdir(fileSizeLimit.directory)) {
          if (!name.startsWith(fileSizeLimit.prefix)) continue;
          const stat = await fsp.stat(path.join(fileSizeLimit.directory, name));
          totalBytes += stat.size;
          if (totalBytes > fileSizeLimit.bytes) {
            abort(new Error("Video sumber melewati batas disk yang dikonfigurasi."));
            break;
          }
        }
      } catch (error) {
        abort(error);
      } finally {
        checkingFiles = false;
      }
    }, 1000);
    sizeMonitor?.unref();

    const collect = (chunk, streamName) => {
      if (captureOutput) outputBytes += chunk.length;
      if (captureOutput && outputBytes > maxOutputBytes) {
        abort(new Error("Output proses video melebihi batas memori aman."));
        return;
      }
      onOutput?.(chunk);
      if (streamName === "stderr") stderr = (stderr + chunk.toString()).slice(-8192);
      if (!captureOutput) return;
      if (streamName === "stdout") stdout += chunk.toString();
    };
    child.stdout.on("data", chunk => collect(chunk, "stdout"));
    child.stderr.on("data", chunk => collect(chunk, "stderr"));
    child.on("error", error => finish(new Error(`Tidak dapat menjalankan ${path.basename(command)}: ${error.message}`)));
    child.on("close", code => {
      if (abortError) finish(abortError);
      else if (code === 0) finish(null, { stdout, stderr });
      else finish(Object.assign(
        new Error(`${path.basename(command)} berhenti dengan kode ${code}: ${stderr.trim().slice(-1200)}`),
        { exitCode: code, stderr }
      ));
    });

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(sizeMonitor);
      clearTimeout(killTimer);
      if (error) reject(error);
      else resolve(result);
    }
  });
}

// Peringatan yt-dlp selalu dicatat, dan baris ERROR menjadi penyebab yang ditampilkan.
async function runYtDlp(args, options) {
  const logWarnings = stderr => ytDlpWarnings(stderr).forEach(line => console.warn(`yt-dlp ${line}`));
  try {
    const result = await runCommand(YT_DLP_PATH, args, options);
    logWarnings(result.stderr);
    return result;
  } catch (error) {
    if (error.stderr === undefined) throw error;
    logWarnings(error.stderr);
    throw ytDlpFailure(error.exitCode, error.stderr);
  }
}

async function restoreJobs() {
  for (const name of await fsp.readdir(JOB_DIR)) {
    if (!name.endsWith(".json")) continue;
    const filepath = path.join(JOB_DIR, name);
    try {
      const job = JSON.parse(await fsp.readFile(filepath, "utf8"));
      if (!isJobShape(job) || Date.now() - job.createdAt >= JOB_TTL_MS) {
        await removeFile(filepath);
        continue;
      }
      if (job.sourcePath && path.dirname(job.sourcePath) !== UPLOAD_DIR) {
        job.sourcePath = null;
      }
      if (job.status === "processing" || job.status === "queued") {
        job.status = "failed";
        job.error = "Server berhenti saat job berjalan. Lanjutkan untuk mencoba kembali segmen yang belum selesai.";
        for (const segment of job.segments || []) {
          if (segment.status === "processing") segment.status = "pending";
        }
      }
      jobs.set(job.id, job);
      await saveJob(job);
    } catch (error) {
      console.error(`Tidak dapat memulihkan job ${name}:`, safeErrorMessage(error));
      await removeFile(filepath);
    }
  }
}

function isJobShape(job) {
  return job && typeof job.id === "string" && /^[a-f0-9-]{36}$/.test(job.id) &&
    typeof job.createdAt === "number" && Array.isArray(job.segments) && Array.isArray(job.candidates);
}

function saveJob(job) {
  job.updatedAt = Date.now();
  job.progress = calculateProgress(job);
  const target = path.join(JOB_DIR, `${job.id}.json`);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  job.saveChain = (job.saveChain || Promise.resolve()).then(async () => {
    const snapshot = { ...job };
    delete snapshot.saveChain;
    await fsp.writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600 });
    await fsp.rename(temporary, target);
  }).catch(async error => {
    await removeFile(temporary);
    throw error;
  });
  return job.saveChain;
}

async function expireOldFiles() {
  if (cleanupRunning) return;
  cleanupRunning = true;
  try {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.status === "processing" || job.status === "queued" || now - job.createdAt < JOB_TTL_MS) continue;
      jobs.delete(id);
      if (job.sourcePath) await removeFile(job.sourcePath);
      await Promise.all(job.clips.map(clip => removeFile(path.join(OUTPUT_DIR, path.basename(clip.url)))));
      await removeFile(path.join(JOB_DIR, `${id}.json`));
    }
    for (const directory of [UPLOAD_DIR, TEMP_DIR, OUTPUT_DIR]) {
      for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name === ".gitkeep" || entry.name.endsWith(".json")) continue;
        const filepath = path.join(directory, entry.name);
        const stat = await fsp.stat(filepath).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
        if (stat && now - stat.mtimeMs >= JOB_TTL_MS) await removeFile(filepath);
      }
    }
  } finally {
    cleanupRunning = false;
  }
}

function publicError(error) {
  if (error instanceof YtDlpError) return error.publicMessage;
  const message = safeErrorMessage(error);
  if (/API key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(message)) {
    return "Akses Gemini ditolak. Periksa GEMINI_API_KEY dan izin API key.";
  }
  return message || "Pemrosesan video gagal. Coba lanjutkan pekerjaan atau unggah file berbeda.";
}

function safeErrorMessage(error) {
  const message = error instanceof Error ? error.message : "";
  const key = process.env.GEMINI_API_KEY;
  return key ? message.replaceAll(key, "[redacted]") : message;
}

function requestedClipCount(value) {
  if (value === undefined || value === null || value === "") return MAX_CLIPS;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > MAX_CLIPS) {
    throw new InputError(`Jumlah klip harus bilangan bulat antara 1 dan ${MAX_CLIPS}.`);
  }
  return count;
}

function positiveInteger(value, name, fallback, maximum) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > maximum) {
    throw new Error(`${name} harus berupa bilangan bulat antara 1 dan ${maximum}.`);
  }
  return parsed;
}

function boundedNumber(value, name, fallback, minimum, maximum) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} harus berada antara ${minimum} dan ${maximum}.`);
  }
  return parsed;
}

function safeText(value, fallback, maxLength = 180) {
  if (typeof value !== "string") return fallback;
  const result = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength);
  return result || fallback;
}

function roundSeconds(value) {
  return Number(value.toFixed(2));
}

function overlapDistance(first, second) {
  const overlap = Math.max(0, Math.min(first.end, second.end) - Math.max(first.start, second.start));
  return -overlap + Math.abs(first.start - second.start) * 0.001;
}

function fileExists(filepath) {
  return fsp.access(filepath).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

async function removeFile(filepath) {
  try {
    await fsp.unlink(filepath);
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`Tidak dapat menghapus file sementara ${path.basename(filepath)}:`, safeErrorMessage(error));
  }
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: `Ukuran video melebihi batas konfigurasi ${MAX_UPLOAD_MB} MB.` });
  }
  if (error.status === 413) {
    return res.status(413).json({ error: "Permintaan terlalu besar. Periksa ukuran data lalu coba lagi." });
  }
  if (error instanceof multer.MulterError || error instanceof InputError || error.status === 400) {
    return res.status(400).json({ error: error.message || "Permintaan tidak valid. Periksa data lalu coba lagi." });
  }
  if (error.code === "ENOSPC") {
    console.error("Penyimpanan server penuh:", safeErrorMessage(error));
    return res.status(507).json({ error: "Penyimpanan server penuh. Hapus hasil lama atau hubungi administrator." });
  }
  console.error("Permintaan gagal di server:", safeErrorMessage(error));
  res.status(500).json({ error: "Server tidak dapat menyelesaikan permintaan. Coba lagi nanti." });
});

let ytDlpAvailable = false;
try {
  await runCommand(YT_DLP_PATH, ["--version"], { timeoutMs: 10_000, maxOutputBytes: 4096 });
  ytDlpAvailable = true;
} catch {
  ytDlpAvailable = false;
}
await restoreJobs();
expireOldFiles().catch(error => console.error("Pembersihan file lama gagal:", safeErrorMessage(error)));
const cleanupTimer = setInterval(() => {
  expireOldFiles().catch(error => console.error("Pembersihan file lama gagal:", safeErrorMessage(error)));
}, 60 * 60 * 1000);
cleanupTimer.unref();

if (process.env.NODE_ENV !== "test") {
  const server = app.listen(PORT, () => console.log(`Gaming Auto Clipper AI aktif di port ${PORT}`));
  server.requestTimeout = 30 * 60 * 1000;
  server.headersTimeout = 31 * 60 * 1000;
}

export { app, publicError, validateVideoUrl };
