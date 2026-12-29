import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { isPublicAddress } from "./network.js";

export async function createSafeEgressProxy({ lookup = dns.lookup } = {}) {
  const server = http.createServer((_request, response) => {
    response.writeHead(403, { connection: "close" }).end("Only validated HTTPS tunnels to public addresses are allowed.");
  });
  server.maxConnections = 32;
  const sockets = new Set();
  const track = socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  server.on("connection", track);
  server.on("connect", async (request, client, head) => {
    const target = parseTarget(request.url);
    if (!target) {
      rejectSocket(client, 403, "Target host is not allowed.");
      return;
    }

    let addresses;
    try {
      addresses = await lookup(target.host, { all: true, verbatim: true });
    } catch {
      rejectSocket(client, 502, "Target address could not be resolved.");
      return;
    }
    if (!addresses.length || addresses.some(({ address, family }) =>
      net.isIP(address) !== family || !isPublicAddress(address)
    )) {
      rejectSocket(client, 403, "Private and reserved addresses are blocked.");
      return;
    }

    const address = addresses[0];
    const upstream = net.createConnection({ host: address.address, port: 443, family: address.family });
    let tunnelEstablished = false;
    track(upstream);
    upstream.setTimeout(120_000);
    upstream.once("connect", () => {
      tunnelEstablished = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("Approved target connection timed out.")));
    upstream.on("error", () => {
      if (tunnelEstablished) client.destroy();
      else rejectSocket(client, 502, "Approved target connection failed.");
    });
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
  });
  server.on("clientError", (_error, socket) => rejectSocket(socket, 400, "Malformed proxy request."));

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      // Tunnel CONNECT yang setengah tertutup tidak boleh menahan job selesai.
      for (const socket of sockets) socket.destroy();
    })
  };
}

function parseTarget(authority) {
  const match = typeof authority === "string" && authority.match(/^([a-z0-9.-]+):(\d{1,5})$/i);
  if (!match || Number(match[2]) !== 443 || match[1].length > 253) return null;
  return { host: match[1].toLowerCase() };
}

function rejectSocket(socket, code, message) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${code} ${code === 403 ? "Forbidden" : code === 502 ? "Bad Gateway" : "Bad Request"}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
}
