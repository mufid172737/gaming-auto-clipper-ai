import dns from "node:dns/promises";
import net from "node:net";

const VIDEO_HOSTS = [
  "youtube.com", "youtu.be", "tiktok.com", "facebook.com", "fb.watch",
  "instagram.com", "twitch.tv", "x.com", "twitter.com"
];
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export async function validateVideoUrl(input, lookup = dns.lookup) {
  if (typeof input !== "string" || input.length > 4096) throw new Error("Masukkan URL video yang valid.");

  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Format URL tidak valid.");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  url.hostname = hostname;
  const isPlatform = VIDEO_HOSTS.some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
  const isDirectMp4 = /\.mp4$/i.test(url.pathname);
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("Gunakan URL HTTPS publik tanpa kredensial atau port khusus.");
  }
  if (!isPlatform && !isDirectMp4) throw new Error("Gunakan URL dari platform video yang didukung atau tautan langsung berakhiran .mp4.");
  if (net.isIP(hostname)) throw new Error("URL dengan alamat IP langsung tidak diizinkan.");

  const videoId = extractVideoId(url);
  if (["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"].includes(hostname) &&
    !VIDEO_ID.test(videoId || "")) {
    throw new Error("URL harus menunjuk ke satu video YouTube, bukan playlist atau halaman lain.");
  }

  let addresses;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error("Host video tidak dapat diverifikasi. Periksa koneksi lalu coba lagi.");
  }
  if (!addresses.length || addresses.some(({ address, family }) =>
    net.isIP(address) !== family || !isPublicAddress(address)
  )) {
    throw new Error("Alamat jaringan URL tidak aman atau tidak dapat diverifikasi.");
  }

  if (VIDEO_ID.test(videoId || "")) {
    url = new URL(`https://www.youtube.com/watch?v=${videoId}`);
  }
  return {
    videoId,
    url: url.toString(),
    host: hostname
  };
}

export function isPublicAddress(address) {
  const version = net.isIP(address);
  if (version === 4) return isPublicIPv4(address);
  if (version !== 6 || address.includes("%")) return false;
  const value = ipv6ToBigInt(address);
  if (value === null) return false;

  const globalUnicastStart = BigInt("0x20000000000000000000000000000000");
  const globalUnicastEnd = BigInt("0x40000000000000000000000000000000");
  if (value < globalUnicastStart || value >= globalUnicastEnd) return false;

  const first32 = value >> 96n;
  const first16 = value >> 112n;
  if (first32 === 0x20010db8n || (first32 & 0xfffffe00n) === 0x20010000n || first16 === 0x2002n) return false;
  if (first16 === 0x3fffn) return false;
  return true;
}

function extractVideoId(url) {
  if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname.toLowerCase())) {
    if (url.pathname === "/watch") return url.searchParams.get("v");
    const match = url.pathname.match(/^\/(?:live|shorts|embed)\/([A-Za-z0-9_-]{11})\/?$/);
    return match?.[1] || null;
  }
  const match = url.pathname.match(/^\/([A-Za-z0-9_-]{11})\/?$/);
  return match?.[1] || null;
}

function isPublicIPv4(address) {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99))) return false;
  if (a === 198 && ((b === 18 || b === 19) || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function ipv6ToBigInt(address) {
  let normalized = address.toLowerCase();
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    const ipv4 = normalized.slice(lastColon + 1);
    if (net.isIP(ipv4) !== 4) return null;
    const [a, b, c, d] = ipv4.split(".").map(Number);
    normalized = `${normalized.slice(0, lastColon)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.reduce((result, group) => (result << 16n) | BigInt(`0x${group}`), 0n);
}
