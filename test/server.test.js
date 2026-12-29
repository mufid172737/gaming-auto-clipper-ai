import assert from "node:assert/strict";
import { after, before, test } from "node:test";

process.env.NODE_ENV = "test";
delete process.env.GEMINI_API_KEY;

const { app, validateClips } = await import("../server.js");
let server;
let baseURL;

before(async () => {
  app.locals.resolvePublicHost = async hostname => {
    if (hostname === "localhost" || hostname.endsWith(".private.test")) {
      return [{ address: "127.0.0.1", family: 4 }];
    }
    if (hostname.endsWith(".mapped.test")) {
      return [{ address: "::ffff:7f00:1", family: 6 }];
    }
    if (hostname.endsWith(".mixed.test")) {
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.1", family: 4 }
      ];
    }
    if (hostname.endsWith(".ipv6.test")) {
      return [{ address: "2606:4700:4700::1111", family: 6 }];
    }
    return [{ address: "93.184.216.34", family: 4 }];
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseURL = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server?.listening) await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
});

async function request(path, options) {
  const response = await fetch(`${baseURL}${path}`, options);
  return { response, body: await response.json() };
}

async function createJob(url) {
  return request("/api/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url })
  });
}

test("health endpoint reports limits without exposing API credentials", async () => {
  const { response, body } = await request("/api/health");
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.geminiConfigured, false);
  assert.equal(body.maxVideoMb, 500);
  assert.equal(JSON.stringify(body).includes("GEMINI_API_KEY"), false);
});

test("supported public video URL families create pollable jobs", async () => {
  const urls = [
    "https://www.youtube.com/watch?v=example",
    "https://youtu.be/example",
    "https://www.tiktok.com/@creator/video/123",
    "https://www.facebook.com/watch/example",
    "https://www.instagram.com/reel/example/",
    "https://www.twitch.tv/videos/123",
    "https://x.com/creator/status/123",
    "https://twitter.com/creator/status/123",
    "https://media.example.test/gameplay.mp4?token=redacted",
    "https://media.ipv6.test/gameplay.mp4"
  ];

  for (const url of urls) {
    const { response, body } = await createJob(url);
    assert.equal(response.status, 201, `${url}: ${body.error || response.status}`);
    const job = await request(`/api/jobs/${encodeURIComponent(body.id)}`);
    assert.equal(job.response.status, 200, url);
    assert.equal(job.body.status, "queued", url);
    assert.equal(job.body.progress, 2, url);
  }
});

test("invalid, unsupported and non-public URLs are rejected", async () => {
  const urls = [
    "not a URL",
    "http://www.youtube.com/watch?v=example",
    "https://user:pass@www.youtube.com/watch?v=example",
    "https://www.youtube.com:8443/watch?v=example",
    "https://not-a-video.example.test/watch",
    "https://127.0.0.1/video.mp4",
    "https://localhost/video.mp4",
    "https://internal.private.test/video.mp4",
    "https://translated.mapped.test/video.mp4",
    "https://mixed.mixed.test/video.mp4",
    `https://www.youtube.com/${"a".repeat(4100)}`
  ];

  for (const url of urls) {
    const { response, body } = await createJob(url);
    assert.equal(response.status, 400, url);
    assert.equal(typeof body.error, "string", url);
    assert.ok(body.error.length > 0, url);
  }
});

test("processing without Gemini configuration fails clearly and remains pollable", async () => {
  const created = await createJob("https://www.youtube.com/watch?v=example");
  assert.equal(created.response.status, 201);

  const processed = await request(`/api/jobs/${created.body.id}/process`, { method: "POST" });
  assert.equal(processed.response.status, 503);
  assert.match(processed.body.error, /Gemini belum dikonfigurasi/);
  assert.equal(JSON.stringify(processed.body).includes("GEMINI_API_KEY="), false);

  const job = await request(`/api/jobs/${created.body.id}`);
  assert.equal(job.body.status, "failed");
  assert.match(job.body.error, /Gemini belum dikonfigurasi/);
});

test("unknown jobs return 404 and the removed upload endpoint stays absent", async () => {
  const missing = await request("/api/jobs/not-a-job");
  assert.equal(missing.response.status, 404);
  const legacyUpload = await fetch(`${baseURL}/api/upload`, { method: "POST" });
  assert.equal(legacyUpload.status, 404);
});

test("clip selection rejects out-of-range timestamps and returns at most eight non-overlapping clips", () => {
  const candidates = Array.from({ length: 10 }, (_, index) => ({
    start: index * 5,
    end: index * 5 + 3,
    title: `Highlight ${index + 1}`,
    reason: "Gameplay moment"
  }));
  candidates.push(
    { start: -1, end: 4, title: "Negative", reason: "" },
    { start: 48, end: 53, title: "Past duration", reason: "" },
    { start: 2, end: 6, title: "Overlapping", reason: "" }
  );

  const clips = validateClips(candidates, 50);
  assert.equal(clips.length, 8);
  assert.ok(clips.every(clip => clip.start >= 0 && clip.end <= 50));
  assert.ok(clips.every((clip, index) => index === 0 || clips[index - 1].end <= clip.start));
});
