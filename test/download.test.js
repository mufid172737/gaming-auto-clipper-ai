import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// yt-dlp tiruan: menguji alur job sampai pesan error tanpa jaringan ke YouTube.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fake-ytdlp-"));
const fake = path.join(directory, "yt-dlp");
fs.writeFileSync(fake, `#!/bin/sh
[ "$1" = "--version" ] && echo fake && exit 0
echo "WARNING: [youtube] something minor" >&2
echo "ERROR: [youtube] AbCdEfGhI_0: Sign in to confirm you're not a bot." >&2
exit 1
`, { mode: 0o755 });
process.env.NODE_ENV = "test";
process.env.ENABLE_PLATFORM_DOWNLOADS = "1";
process.env.YT_DLP_PATH = fake;
process.env.GEMINI_API_KEY = "test-key";

const { app } = await import("../server.js");
app.locals.resolvePublicHost = async () => [{ address: "93.184.216.34", family: 4 }];
const server = app.listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(directory, { recursive: true, force: true });
});

test("a failed download shows the real yt-dlp cause on the job", async context => {
  const warn = context.mock.method(console, "warn", () => {});
  const log = context.mock.method(console, "error", () => {});
  const created = await (await fetch(`${baseURL}/api/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://www.twitch.tv/videos/123" })
  })).json();
  await fetch(`${baseURL}/api/jobs/${created.id}/process`, { method: "POST" });

  let job;
  for (let attempt = 0; attempt < 100; attempt++) {
    job = await (await fetch(`${baseURL}/api/jobs/${created.id}`)).json();
    if (job.status === "failed") break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(job.status, "failed");
  assert.match(job.error, /verifikasi bot/);
  assert.match(warn.mock.calls.map(call => call.arguments.join(" ")).join("\n"), /something minor/);
  assert.match(log.mock.calls.map(call => call.arguments.join(" ")).join("\n"), /not a bot/);
  fs.rmSync(new URL(`../uploads/jobs/${created.id}.json`, import.meta.url), { force: true });
});
