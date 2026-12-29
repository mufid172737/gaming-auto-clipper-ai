import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createSafeEgressProxy } from "../lib/egress-proxy.js";

// Regresi: koneksi yang masih terbuka membuat close() menggantung dan job macet di "processing".
test("proxy close does not wait for open connections", { timeout: 5000 }, async () => {
  const proxy = await createSafeEgressProxy();
  const socket = net.connect(Number(new URL(proxy.url).port), "127.0.0.1");
  await new Promise(resolve => socket.once("connect", resolve));
  const closed = new Promise(resolve => socket.once("close", resolve));
  socket.on("error", () => {});
  await new Promise(resolve => setTimeout(resolve, 50));
  await proxy.close();
  await closed;
  assert.ok(socket.destroyed);
});
