import test from "node:test";
import assert from "node:assert/strict";
import { isPublicAddress, validateVideoUrl } from "../lib/network.js";
import { createSafeEgressProxy } from "../lib/egress-proxy.js";
import net from "node:net";

test("SSRF address filter blocks reserved IPv4 and IPv6 ranges", () => {
  for (const address of ["127.0.0.1", "10.0.0.2", "169.254.169.254", "192.168.1.1", "100.64.0.1", "224.0.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "2001:db8::1", "2001:20::1", "2002:0808:0808::1", "3fff::1"]) {
    assert.equal(isPublicAddress(address), false, `${address} must be blocked`);
  }
  for (const address of ["8.8.8.8", "142.250.72.14", "2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(isPublicAddress(address), true, `${address} should be public`);
  }
});

test("video URL validation canonicalizes YouTube links and verifies all resolved addresses", async () => {
  const lookup = async () => [{ address: "142.250.72.14", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }];
  const result = await validateVideoUrl("https://youtu.be/AbCdEfGhI_0?t=300", lookup);
  assert.equal(result.videoId, "AbCdEfGhI_0");
  assert.equal(result.url, "https://www.youtube.com/watch?v=AbCdEfGhI_0");
});

test("video URL validation accepts supported platforms and direct MP4 URLs", async () => {
  const lookup = async () => [{ address: "8.8.8.8", family: 4 }];
  const platforms = [
    "https://www.tiktok.com/@creator/video/123",
    "https://www.facebook.com/watch/example",
    "https://www.instagram.com/reel/example/",
    "https://www.twitch.tv/videos/123",
    "https://x.com/creator/status/123",
    "https://twitter.com/creator/status/123",
    "https://media.example.test/gameplay.mp4?token=redacted"
  ];
  for (const url of platforms) assert.ok((await validateVideoUrl(url, lookup)).url);
});

test("video URL validation rejects unsafe URLs, private DNS results and non-video pages", async () => {
  const lookupPublic = async () => [{ address: "8.8.8.8", family: 4 }];
  await assert.rejects(validateVideoUrl("http://youtube.com/watch?v=AbCdEfGhI_0", lookupPublic), /HTTPS/);
  await assert.rejects(validateVideoUrl("https://youtube.com.attacker.test/watch?v=AbCdEfGhI_0", lookupPublic), /platform video|HTTPS/);
  await assert.rejects(validateVideoUrl("https://youtube.com/playlist?list=PL123456789", lookupPublic), /one video|satu video/);
  await assert.rejects(
    validateVideoUrl("https://youtube.com/watch?v=AbCdEfGhI_0", async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 }
    ]),
    /unsafe|tidak aman/
  );
  await assert.rejects(validateVideoUrl("https://127.0.0.1/video.mp4", lookupPublic), /IP/);
});

test("restricted egress proxy rejects private IPv6 DNS answers", async () => {
  const proxy = await createSafeEgressProxy({
    lookup: async host => host.startsWith("private.")
      ? [{ address: "fd00::1", family: 6 }]
      : [{ address: "142.250.72.14", family: 4 }]
  });
  try {
    const request = (authority) => new Promise((resolve, reject) => {
      const socket = net.connect(Number(new URL(proxy.url).port), "127.0.0.1", () => {
        socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
      });
      let response = "";
      socket.on("data", chunk => {
        response += chunk;
        if (response.includes("\r\n\r\n")) {
          socket.destroy();
          resolve(response.split("\r\n", 1)[0]);
        }
      });
      socket.on("error", reject);
    });
    assert.match(await request("private.googlevideo.com:443"), /^HTTP\/1\.1 403/);
  } finally {
    await proxy.close();
  }
});
