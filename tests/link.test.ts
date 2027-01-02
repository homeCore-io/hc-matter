// The two long-lived connections noticing a peer that stops answering without
// closing. Loopback only: nothing here speaks Matter.
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { HomeLink } from "../src/bridge/home.js";
import { MatterLink } from "../src/link.js";

describe("the link to matter-server", () => {
  it("counts a server that stops answering as lost, and connects again", async () => {
    vi.useFakeTimers();
    try {
      const onDown = vi.fn();
      const link = new MatterLink("/nonexistent/hc-matter-test.sock", () => {}, { onNodes: () => {}, onNodeChanged: () => {}, onDown }) as any;
      const client = { fetchServerInfo: vi.fn().mockRejectedValue(new Error("timed out")), disconnect: vi.fn() };
      link.connect = vi.fn();
      link.client = client;
      link.watch(client);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.fetchServerInfo).toHaveBeenCalled();
      expect(onDown).toHaveBeenCalledOnce();
      expect(link.client).toBeNull();
      expect(client.disconnect).toHaveBeenCalled();
      link.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a server stuck while it is connected to", () => {
  it("is connected to again once it is gone", async () => {
    const socket = join(mkdtempSync(join(tmpdir(), "hc-matter-link-")), "s.sock");
    const http = createServer();
    const mute = new WebSocketServer({ server: http });
    let connections = 0;
    mute.on("connection", () => connections++);
    await new Promise<void>((r) => http.listen(socket, r));
    const link = new MatterLink(socket, () => {}, { onNodes: () => {}, onNodeChanged: () => {}, onDown: () => {} });
    try {
      link.connect();
      await vi.waitFor(() => expect(connections).toBe(1));
      // Killed: its connections close.
      for (const c of mute.clients) c.terminate();
      await vi.waitFor(() => expect(connections).toBe(2), { timeout: 5000 });
    } finally {
      link.close();
      for (const c of mute.clients) c.terminate();
      await new Promise((r) => http.close(r));
    }
  });
});

describe("the bridge's stream from homeCore", () => {
  it("starts again when its pings go unanswered", async () => {
    // A homeCore that accepts the stream and then never answers a ping.
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    let connections = 0;
    server.on("connection", () => {
      connections += 1;
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const said: string[] = [];
    const link = new HomeLink((_l, m) => said.push(m), {
      onSnapshot: () => {}, onState: () => {}, onAvailability: () => {}, onDevice: () => {}, onRemoved: () => {},
    });
    try {
      link.setAccess(`http://127.0.0.1:${port}`, "k");
      await vi.waitFor(() => expect(link.connected).toBe(true));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(said.some((m) => /stopped answering/.test(m))).toBe(true));
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(connections).toBe(2));
    } finally {
      link.close();
      vi.useRealTimers();
      await new Promise((r) => server.close(r));
    }
  });
});
