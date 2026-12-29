// Membaca MP4 jarak jauh per rentang byte tanpa menyimpan sumbernya di disk.
// Semua koneksi, termasuk setiap redirect, wajib lewat proxy egress aman.
import fs from "node:fs";
import http from "node:http";
import tls from "node:tls";

const SYSTEM_CA = "/etc/ssl/certs/ca-certificates.crt";

export function ffmpegInputArgs({ caFile } = {}) {
  const ca = caFile || (fs.existsSync(SYSTEM_CA) ? SYSTEM_CA : null);
  return [
    // Tanpa "file" dan "http": redirect tidak bisa membaca disk atau turun ke HTTP polos.
    "-protocol_whitelist", "https,tls,tcp,httpproxy",
    "-tls_verify", "1",
    ...(ca ? ["-ca_file", ca] : []),
    "-rw_timeout", "30000000",
    "-reconnect", "1",
    "-reconnect_streamed", "1",
    "-reconnect_on_network_error", "1",
    "-reconnect_delay_max", "10",
    "-f", "mov"
  ];
}

export function proxyEnv(proxyUrl) {
  return { http_proxy: proxyUrl, no_proxy: "" };
}

// Memastikan server mendukung Range (wajib untuk seek) dan membaca ukuran file.
export async function inspectRemote(input, { proxyUrl, ca, maxRedirects = 5 }) {
  let url = new URL(input);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (url.protocol !== "https:" || (url.port && url.port !== "443")) {
      throw new Error("Tautan video mengalihkan ke alamat yang tidak diizinkan.");
    }
    const response = await rangeRequest(url, proxyUrl, ca);
    const { statusCode, headers } = response;
    if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
      url = new URL(headers.location, url);
      continue;
    }
    if (statusCode === 206) {
      const size = Number(/\/(\d+)\s*$/.exec(headers["content-range"] || "")?.[1]);
      if (!Number.isFinite(size) || size <= 0) throw new Error("Server video tidak melaporkan ukuran file.");
      return { size };
    }
    if (statusCode === 200) {
      throw new Error("Server video tidak mendukung pembacaan sebagian (HTTP Range), sehingga video tidak dapat diproses tanpa diunduh penuh.");
    }
    throw new Error(`Server video menjawab HTTP ${statusCode}. Pastikan tautan publik dan belum kedaluwarsa.`);
  }
  throw new Error("Tautan video terlalu banyak mengalihkan.");
}

function rangeRequest(url, proxyUrl, ca) {
  const authority = `${url.hostname}:443`;
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Tidak dapat terhubung ke server video."));
    const connect = http.request(proxyUrl, { method: "CONNECT", path: authority, headers: { host: authority }, timeout: 30_000 });
    connect.on("timeout", () => connect.destroy(new Error("timeout")));
    connect.on("error", fail);
    connect.on("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(response.statusCode === 403 ? "Alamat tujuan tautan video tidak diizinkan." : "Tidak dapat terhubung ke server video."));
        return;
      }
      const secure = tls.connect({ socket, servername: url.hostname, ca });
      secure.once("error", fail);
      const request = http.request({
        createConnection: () => secure,
        path: `${url.pathname}${url.search}`,
        headers: { host: url.hostname, range: "bytes=0-0", connection: "close", "user-agent": "gaming-auto-clipper-ai" },
        timeout: 30_000
      }, reply => {
        resolve({ statusCode: reply.statusCode, headers: reply.headers });
        secure.destroy();
      });
      request.on("timeout", () => request.destroy(new Error("timeout")));
      request.on("error", fail);
      request.end();
    });
    connect.end();
  });
}
