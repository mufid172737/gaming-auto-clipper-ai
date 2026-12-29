// Integrasi dengan FFmpeg/FFprobe asli dan server HTTPS lokal. Gemini DITIRU (tanpa API key).
// Dilewati bila ffmpeg, ffprobe, atau openssl tidak tersedia.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const has = command => { try { execFileSync(command, ["-version"], { stdio: "ignore" }); return true; } catch { return false; } };
const ready = has(process.env.FFMPEG_PATH || "ffmpeg") && has(process.env.FFPROBE_PATH || "ffprobe") &&
  (() => { try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const LONG_SECONDS = Number(process.env.LONG_SECONDS || 620);

test("pipeline with real FFmpeg (Gemini stubbed)", { skip: !ready && "ffmpeg/ffprobe/openssl tidak tersedia", timeout: 3_600_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-"));
  const run = (...args) => execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-y", ...args]);
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert,
    "-subj", "/CN=media.clip.test", "-addext", "subjectAltName=DNS:media.clip.test"], { stdio: "ignore" });
  const synth = (file, seconds, size, rate, extra = []) => run("-f", "lavfi", "-i", `testsrc=size=${size}:rate=${rate}`,
    "-f", "lavfi", "-i", "sine=frequency=440", "-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast",
    "-pix_fmt", "yuv420p", "-c:a", "aac", ...extra, path.join(dir, file));
  synth("long.mp4", LONG_SECONDS, "320x180", 5); // moov di akhir file, sengaja
  synth("same.mp4", 620, "320x180", 5); // file "asli" untuk job YouTube (dibuat di awal agar tidak memblokir server)
  synth("hd.mp4", 40, "1920x1080", 30, ["-movflags", "+faststart"]);
  synth("odd.mp4", 20, "654x368", 24); // rasio yang menghasilkan tinggi ganjil saat diskalakan

  // Server HTTPS: /norange/ mengabaikan Range, /cut memutus koneksi, /redirect/ mengalihkan.
  let cut = false;
  const ranges = [];
  const origin = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const url = new URL(req.url, "https://media.clip.test");
    if (url.pathname === "/redirect/internal.mp4") return res.writeHead(302, { location: "https://internal.clip.test/x.mp4" }).end();
    if (url.pathname === "/redirect/http.mp4") return res.writeHead(302, { location: "http://media.clip.test/hd.mp4" }).end();
    const file = path.join(dir, path.basename(url.pathname));
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    const size = fs.statSync(file).size;
    const match = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    ranges.push(req.headers.range || "");
    if (!match || url.pathname.startsWith("/norange/")) {
      res.writeHead(200, { "content-length": size });
      return fs.createReadStream(file).pipe(res);
    }
    let start = Number(match[1] || 0);
    const end = match[2] ? Number(match[2]) : size - 1;
    if (cut && start > size * 0.3 && start < size * 0.8) return req.socket.destroy();
    const last = cut && start < size * 0.3 ? Math.floor(size * 0.3) : end;
    res.writeHead(206, { "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes" });
    const stream = fs.createReadStream(file, { start, end: last });
    stream.pipe(res, { end: last === end });
    stream.on("end", () => { if (last !== end) setTimeout(() => req.socket.destroy(), 100); });
  });
  await new Promise(resolve => origin.listen(0, "127.0.0.1", resolve));

  // Proxy uji: meniru aturan proxy aman, tetapi meneruskan media.clip.test ke server lokal.
  const tunnels = [];
  const proxyServer = http.createServer();
  proxyServer.on("connect", (req, client) => {
    tunnels.push(req.url);
    if (req.url !== "media.clip.test:443") return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const upstream = net.connect(origin.address().port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
  });
  await new Promise(resolve => proxyServer.listen(0, "127.0.0.1", resolve));

  // Gemini tiruan di level fetch.
  const gemini = { calls: [], uploads: 0, failOn: null };
  const realFetch = globalThis.fetch;
  const json = (body, headers = {}, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const remoteFile = { name: "files/x", uri: "https://generativelanguage.googleapis.com/v1beta/files/x", mimeType: "video/mp4", state: "ACTIVE" };
  const scores = Object.fromEntries(["actionIntensity", "difficultyUniqueness", "eventClarity", "tensionPayoff", "audienceAppeal", "contextIndependence", "visualAudioQuality"].map(name => [name, 90]));
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input.url || input);
    if (!url.includes("googleapis.com")) return realFetch(input, init);
    if (url.includes("/upload/session")) { gemini.uploads++; return json({ file: remoteFile }, { "x-goog-upload-status": "final" }); }
    if (url.includes("/upload/")) return json({}, { "x-goog-upload-url": "https://generativelanguage.googleapis.com/upload/session", "x-goog-upload-status": "active" });
    if (!url.includes(":generateContent")) return json(remoteFile);
    const body = JSON.parse(String(init.body));
    const parts = body.contents[0].parts;
    gemini.calls.push({ url, parts });
    let out;
    const text = parts.at(-1).text;
    if (text.includes("Daftar kandidat lengkap")) {
      const list = JSON.parse(text.slice(text.indexOf("Daftar kandidat lengkap: ") + 25));
      out = { selections: list.slice(-2).map(item => ({ id: item.id, score: 90, title: "Uji", category: "Clutch", reason: "stub" })) };
    } else {
      if (gemini.failOn?.()) return json({ error: { code: 400, message: "stub gagal", status: "INVALID_ARGUMENT" } }, {}, 400);
      const from = Number.parseInt(parts[0].videoMetadata?.startOffset || "0", 10);
      out = { candidates: [{ start: from + 10, end: from + 22, title: "Uji", category: "Clutch", reason: "stub", scores }] };
    }
    return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] });
  };

  process.env.NODE_ENV = "test";
  process.env.GEMINI_API_KEY = "stub-key";
  const { app } = await import("../server.js");
  app.locals.resolvePublicHost = async () => [{ address: "93.184.216.34", family: 4 }];
  app.locals.caFile = cert;
  app.locals.createEgressProxy = async () => ({ url: `http://127.0.0.1:${proxyServer.address().port}`, close: async () => {} });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const created = [];
  t.mock.method(console, "error", () => {});

  const post = async (route, body) => {
    const response = await realFetch(base + route, body instanceof FormData ? { method: "POST", body } :
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
    return { status: response.status, ...await response.json() };
  };
  const wait = async id => {
    for (;;) {
      const job = await (await realFetch(`${base}/api/jobs/${id}`)).json();
      if (job.status === "completed" || job.status === "failed") return job;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const start = async (url, extra = {}) => {
    const job = await post("/api/jobs", { url, maxClips: 2, ...extra });
    assert.equal(job.status, 201, job.error);
    created.push(job.id);
    await post(`/api/jobs/${job.id}/process`);
    return job.id;
  };
  const checkClips = async job => {
    for (const clip of job.clips) {
      const response = await realFetch(base + clip.url);
      assert.equal(response.status, 200);
      const file = path.join(dir, "out.mp4");
      fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
      const info = JSON.parse(execFileSync(process.env.FFPROBE_PATH || "ffprobe", ["-v", "error", "-show_entries",
        "stream=codec_name,width,height,duration", "-of", "json", file]));
      const [video, audio] = info.streams;
      assert.deepEqual([video.codec_name, video.width, video.height, audio.codec_name], ["h264", 1080, 1920, "aac"]);
      assert.ok(Math.abs(video.duration - audio.duration) < 0.15, "audio dan video sinkron");
      assert.ok(Math.abs(video.duration - clip.duration) < 0.5);
    }
  };
  const sourceFiles = id => fs.readdirSync(new URL("../uploads", import.meta.url)).filter(name => name.startsWith(id));
  const segmentCalls = () => gemini.calls.filter(call => !call.parts.at(-1).text.includes("Daftar kandidat")).length;

  try {
    await t.test("direct MP4 1080p with audio: streamed, rendered, downloadable", async () => {
      const id = await start("https://media.clip.test/hd.mp4");
      const job = await wait(id);
      assert.equal(job.error, null);
      assert.ok(job.clips.length >= 1);
      await checkClips(job);
      assert.ok(tunnels.includes("media.clip.test:443"), "FFmpeg harus lewat proxy");
      assert.ok(ranges.some(range => range.startsWith("bytes=")));
      assert.deepEqual(sourceFiles(id), []);
    });

    await t.test("odd aspect ratio is analyzed and rendered", async () => {
      const job = await wait(await start("https://media.clip.test/odd.mp4"));
      assert.equal(job.status, "completed", job.error);
    });

    await t.test("long video: every segment analyzed once, Gemini failure resumes from checkpoint", async () => {
      let n = 0;
      gemini.failOn = () => ++n === 4;
      const id = await start("https://media.clip.test/long.mp4");
      let job = await wait(id);
      assert.equal(job.status, "failed");
      assert.deepEqual(job.clips, []);
      const done = job.completedSegments;
      assert.ok(done >= 1 && done < job.totalSegments);
      gemini.failOn = null;
      const before = segmentCalls();
      await post(`/api/jobs/${id}/process`);
      job = await wait(id);
      assert.equal(job.error, null);
      assert.equal(job.completedSegments, job.totalSegments);
      assert.equal(job.segments[0].start, 0);
      assert.ok(Math.abs(job.segments.at(-1).end - LONG_SECONDS) < 1);
      // Satu pemindaian + satu pemeriksaan ulang per segmen yang belum selesai.
      assert.equal(segmentCalls() - before, (job.totalSegments - done) * 2);
      await checkClips(job);
      assert.deepEqual(sourceFiles(id), []);
    });

    await t.test("connection drop is not reported as a full analysis", async () => {
      cut = true;
      const id = await start("https://media.clip.test/long.mp4?cut=1");
      let job = await wait(id);
      assert.equal(job.status, "failed", "harus gagal saat sumber terputus");
      assert.ok(job.completedSegments < job.totalSegments || job.totalSegments === 0);
      assert.deepEqual(job.clips, []);
      cut = false;
      await post(`/api/jobs/${id}/process`);
      job = await wait(id);
      assert.equal(job.error, null);
    });

    await t.test("source failures give a specific message", async () => {
      for (const [url, pattern] of [
        ["https://media.clip.test/missing.mp4", /HTTP 404/],
        ["https://media.clip.test/norange/hd.mp4", /Range/],
        ["https://media.clip.test/redirect/internal.mp4", /tidak diizinkan/],
        ["https://media.clip.test/redirect/http.mp4", /tidak diizinkan/]
      ]) {
        const job = await wait(await start(url));
        assert.equal(job.status, "failed", url);
        assert.match(job.error, pattern, url);
      }
    });

    await t.test("YouTube URL: analyzed by URL, no download; attaching the file renders", async () => {
      gemini.calls.length = 0;
      const uploads = gemini.uploads;
      const id = await start("https://youtu.be/AbCdEfGhI_0", { durationSeconds: 620 });
      let job = await wait(id);
      assert.equal(job.error, null);
      assert.equal(job.totalSegments, 3);
      assert.ok(job.moments.length >= 1);
      assert.deepEqual(job.clips, []);
      assert.equal(gemini.uploads, uploads);
      const offsets = gemini.calls.filter(call => call.parts[0].fileData).map(call => call.parts[0].videoMetadata.startOffset);
      for (const offset of ["0s", "270s", "540s"]) assert.ok(offsets.includes(offset));
      assert.ok(job.moments.every(moment => moment.end <= 620));

      const attach = async file => {
        const body = new FormData();
        body.append("video", new Blob([fs.readFileSync(path.join(dir, file))], { type: "video/mp4" }), file);
        return post(`/api/jobs/${id}/source`, body);
      };
      const wrong = await attach("hd.mp4");
      assert.equal(wrong.status, 400);
      assert.match(wrong.error, /tidak cocok/);
      const calls = gemini.calls.length;
      assert.equal((await attach("same.mp4")).status, "queued");
      job = await wait(id);
      assert.equal(job.error, null);
      assert.equal(job.clips.length, job.moments.length);
      assert.equal(gemini.calls.length, calls, "tanpa analisis ulang");
      await checkClips(job);
    });
  } finally {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
    origin.closeAllConnections();
    origin.close();
    proxyServer.closeAllConnections();
    proxyServer.close();
    for (const id of created) {
      fs.rmSync(new URL(`../uploads/jobs/${id}.json`, import.meta.url), { force: true });
      for (const name of fs.readdirSync(new URL("../outputs", import.meta.url))) {
        if (name.startsWith(id)) fs.rmSync(new URL(`../outputs/${name}`, import.meta.url), { force: true });
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
