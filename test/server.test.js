import assert from "node:assert/strict";
import { after, before, test } from "node:test";

process.env.NODE_ENV = "test";
delete process.env.GEMINI_API_KEY;

const { app, publicError } = await import("../server.js");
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

async function createJob(url, durationSeconds = 600) {
  return request("/api/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url, durationSeconds })
  });
}

test("health endpoint reports limits without exposing API credentials", async () => {
  const { response, body } = await request("/api/health");
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.geminiConfigured, false);
  assert.equal(body.maxUploadMb, 2048);
  assert.equal(JSON.stringify(body).includes("GEMINI_API_KEY"), false);
});

test("public errors redact the configured Gemini API key", () => {
  const previousKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-gemini-secret";
  try {
    const message = publicError(new Error("Provider rejected test-gemini-secret"));
    assert.equal(message.includes("test-gemini-secret"), false);
    assert.match(message, /\[redacted\]/);
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test("supported public video URL families create pollable jobs", async () => {
  const urls = [
    "https://www.youtube.com/watch?v=AbCdEfGhI_0",
    "https://youtu.be/AbCdEfGhI_0",
    "https://media.example.test/gameplay.mp4?token=redacted",
    "https://media.ipv6.test/gameplay.mp4"
  ];

  for (const url of urls) {
    const { response, body } = await createJob(url);
    assert.equal(response.status, 201, `${url}: ${body.error || response.status}`);
    const job = await request(`/api/jobs/${encodeURIComponent(body.id)}`);
    assert.equal(job.response.status, 200, url);
    assert.equal(job.body.status, "uploaded", url);
    assert.equal(job.body.progress, 1, url);
  }
});

test("platform downloads are disabled by default and YouTube needs a duration", async () => {
  for (const url of [
    "https://www.tiktok.com/@creator/video/123",
    "https://www.facebook.com/watch/example",
    "https://www.instagram.com/reel/example/",
    "https://www.twitch.tv/videos/123",
    "https://x.com/creator/status/123",
    "https://twitter.com/creator/status/123"
  ]) {
    const { response, body } = await createJob(url);
    assert.equal(response.status, 400, url);
    assert.match(body.error, /dilarang ketentuan platform/);
  }
  for (const duration of [null, 0, 13 * 3600, "abc"]) {
    const { response } = await createJob("https://youtu.be/AbCdEfGhI_0", duration);
    assert.equal(response.status, 400, String(duration));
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
  const created = await createJob("https://www.youtube.com/watch?v=AbCdEfGhI_0");
  assert.equal(created.response.status, 201);

  const processed = await request(`/api/jobs/${created.body.id}/process`, { method: "POST" });
  assert.equal(processed.response.status, 503);
  assert.match(processed.body.error, /Gemini belum dikonfigurasi/);
  assert.equal(JSON.stringify(processed.body).includes("GEMINI_API_KEY="), false);

  const job = await request(`/api/jobs/${created.body.id}`);
  assert.equal(job.body.status, "uploaded");
});

test("unknown jobs return 404 and file uploads remain available", async () => {
  const missing = await request("/api/jobs/not-a-job");
  assert.equal(missing.response.status, 404);
  const missingFile = await fetch(`${baseURL}/api/upload`, { method: "POST" });
  assert.equal(missingFile.status, 400);
});
