import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FORMAT_ARGS, downloadArgs, metadataArgs, ytDlpFailure, ytDlpWarnings } from "../lib/ytdlp.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = file => fs.readFileSync(path.join(ROOT, file), "utf8");
const options = { proxyUrl: "http://127.0.0.1:1", url: "https://youtu.be/AbCdEfGhI_0", nodePath: "/usr/bin/node" };
const metadata = metadataArgs(options);
const download = downloadArgs({ ...options, outputTemplate: "/tmp/x.%(ext)s", maxSourceGb: 8 });
const valueOf = (args, flag) => args[args.indexOf(flag) + 1];

test("both yt-dlp calls use the Node runtime and no deprecated or silencing options", () => {
  for (const args of [metadata, download]) {
    assert.equal(valueOf(args, "--js-runtimes"), "node:/usr/bin/node");
    assert.ok(args.indexOf("--no-js-runtimes") < args.indexOf("--js-runtimes"));
    for (const banned of ["--no-call-home", "--no-warnings", "--cookies", "--cookies-from-browser"]) {
      assert.equal(args.includes(banned), false, banned);
    }
    assert.ok(args.includes("--ignore-config"));
    assert.equal(args.at(-1), options.url);
  }
  assert.doesNotMatch(read("server.js"), /--no-call-home|--no-warnings|--cookies/);
});

test("metadata and download select the same format and keep the 8 GB limit", () => {
  for (const args of [metadata, download]) {
    assert.equal(valueOf(args, "--format"), valueOf(FORMAT_ARGS, "--format"));
    assert.equal(valueOf(args, "--format-sort"), "res:1080,acodec:aac");
  }
  assert.equal(valueOf(download, "--max-filesize"), "8G");
  assert.match(read("server.js"), /"MAX_SOURCE_GB", 8, 512/);
});

test("Docker image provides Node 22+, yt-dlp[default] and yt-dlp-ejs", () => {
  const dockerfile = read("Dockerfile");
  assert.ok(Number(dockerfile.match(/^FROM node:(\d+)/m)[1]) >= 22);
  assert.match(dockerfile, /"yt-dlp\[default\]==\$\{YT_DLP_VERSION\}"/);
  assert.match(dockerfile, /import yt_dlp_ejs/);
});

const BOT = "ERROR: [youtube] sDBHPia4qTQ: Sign in to confirm you’re not a bot. Use --cookies for the authentication.";

test("bot verification is reported even when warnings come first", () => {
  const error = ytDlpFailure(1, `Deprecated Feature: something\nWARNING: [youtube] slow\n${BOT}\n`);
  assert.match(error.publicMessage, /verifikasi bot/);
  assert.match(error.message, /^yt-dlp berhenti dengan kode 1: ERROR: .*not a bot/);
  assert.doesNotMatch(error.message, /Deprecated/);
});

test("other failures name their cause and redact URL queries", () => {
  assert.match(ytDlpFailure(1, "ERROR: [youtube] x: Private video").publicMessage, /privat/);
  assert.match(ytDlpFailure(1, "ERROR: unable to download: HTTP Error 429: Too Many Requests").publicMessage, /429/);
  const unknown = ytDlpFailure(2, "ERROR: Unable to fetch https://cdn.example.test/v.mp4?token=secret");
  assert.match(unknown.publicMessage, /Unable to fetch/);
  assert.doesNotMatch(unknown.message + unknown.publicMessage, /secret/);
});

test("warnings are kept for logging, without duplicates", () => {
  assert.deepEqual(ytDlpWarnings(`WARNING: a\nWARNING: a\n${BOT}\nWARNING: b`), ["WARNING: a", "WARNING: b"]);
});

const ytDlp = process.env.YT_DLP_PATH || "yt-dlp";
const hasYtDlp = spawnSync(ytDlp, ["--version"]).status === 0;

function select(info) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ytdlp-test-"));
  try {
    const file = path.join(directory, "info.json");
    fs.writeFileSync(file, JSON.stringify(info));
    const result = spawnSync(ytDlp, [
      "--ignore-config", "--load-info-json", file, ...FORMAT_ARGS, "--simulate", "--print", "%(format_id)s"
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("real yt-dlp picks at most 1080p with AAC audio", { skip: !hasYtDlp && "yt-dlp not installed" }, () => {
  const fixture = JSON.parse(read("test/fixtures/formats.json"));
  assert.equal(select(fixture), "v1080+audio-aac");

  // Video vertikal: 1080×1920 masih 1080p.
  const vertical = {
    ...fixture,
    formats: fixture.formats.map(format => format.width
      ? { ...format, width: format.height, height: format.width }
      : format)
  };
  assert.equal(select(vertical), "v1080+audio-aac");

  const onlyHigh = { ...fixture, formats: fixture.formats.filter(format => !["v720", "v1080"].includes(format.format_id)) };
  assert.equal(select(onlyHigh), "v1440+audio-aac");
});
