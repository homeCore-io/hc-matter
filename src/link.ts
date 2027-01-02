// The connection to matter-server's WebSocket API, over its unix socket.
//
// One MatterClient per connection: when the server restarts, the socket
// closes, and this connects again (with backoff) as soon as the supervisor
// says the new one is listening.

import { MatterClient, type MatterNode, type MatterNodeEvent, type NodesChangedDetail } from "@matter-server/ws-client";
import WebSocket from "ws";
import type { NodeData } from "./devices.js";
import type { Log } from "./server.js";

export interface LinkEvents {
  /** Connected, with every node the server has. */
  onNodes(nodes: NodeData[]): void;
  onNodeChanged(detail: NodesChangedDetail, node: NodeData | null): void;
  onDown(): void;
  /** A device reported an event: a button pressed, an alarm sounded. */
  onEvent?(event: MatterNodeEvent): void;
}

export function nodeDataOf(node: MatterNode): NodeData {
  return {
    node_id: node.node_id,
    available: node.available,
    is_bridge: node.is_bridge,
    attributes: node.attributes,
    endpoint_parents: node.endpoint_parents,
    date_commissioned: node.date_commissioned,
    last_interview: node.last_interview,
  };
}

/** A node id from text: a bigint where a number would lose digits. */
export function parseNodeId(id: string | number | bigint): number | bigint {
  if (typeof id !== "string") return id;
  if (!/^\d+$/.test(id)) throw new Error(`not a node id: ${id}`);
  const n = Number(id);
  return Number.isSafeInteger(n) ? n : BigInt(id);
}

const LIVENESS_EVERY_MS = 60_000;
const LIVENESS_TIMEOUT_MS = 20_000;

export class MatterLink {
  client: MatterClient | null = null;
  /** A connection being made: a second attempt meanwhile would leak one. */
  private connecting: MatterClient | null = null;
  private retry: NodeJS.Timeout | null = null;
  private backoff = 500;
  private closed = false;
  /** Asks the connected server something small now and then: a hung one closes nothing. */
  private beat: NodeJS.Timeout | null = null;

  constructor(private readonly socket: string, private readonly log: Log, private readonly events: LinkEvents) {}

  get connected(): boolean {
    return this.client !== null;
  }

  /** Connect now; on failure, keep trying. */
  connect(): void {
    if (this.closed || this.client || this.connecting) return;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    const url = `ws+unix://${this.socket}:/ws`;
    const client = new MatterClient(url, {
      wsFactory: (u: string) => new WebSocket(u, { handshakeTimeout: 20_000 }) as never,
      logger: {
        debug: () => {},
        info: (m: string) => this.log("debug", `matter link: ${m}`),
        warn: (m: string) => this.log("warn", `matter link: ${m}`),
        error: (m: string) => this.log("error", `matter link: ${m}`),
      },
    });
    this.connecting = client;
    client.addEventListener("connection_lost", () => this.lost(client));
    client.addEventListener("server_shutdown", () => this.lost(client));
    client.addNodeEventListener((event) => {
      if (this.client === client) this.events.onEvent?.(event);
    });
    client.addEventListener("nodes_changed", (detail) => {
      if (this.client !== client) return;
      const node = client.nodes[String(detail.nodeId)];
      this.events.onNodeChanged(detail, node ? nodeDataOf(node) : null);
    });
    client
      .startListening()
      .then(() => {
        this.connecting = null;
        if (this.closed) return client.disconnect();
        this.client = client;
        this.backoff = 500;
        this.watch(client);
        const info = client.serverInfo;
        this.log("info", `connected to matter-server ${info.sdk_version} (schema ${info.schema_version}, fabric ${String(info.compressed_fabric_id)}); reading its Matter nodes`);
        this.events.onNodes(Object.values(client.nodes).map(nodeDataOf));
      })
      .catch((e: Error) => {
        this.connecting = null;
        this.log("debug", `matter-server is not answering yet: ${e.message}`);
        try {
          client.disconnect();
        } catch {
          // already closed
        }
        this.schedule();
      });
  }

  /**
   * A server that hangs keeps its socket open, and the link would wait on it
   * for good, every command timing out. Ask it something small each minute;
   * no answer is a lost connection, and the link connects again.
   */
  private watch(client: MatterClient): void {
    if (this.beat) clearInterval(this.beat);
    let asking = false;
    this.beat = setInterval(() => {
      if (this.client !== client || asking) return;
      asking = true;
      client
        .fetchServerInfo(LIVENESS_TIMEOUT_MS)
        .catch((e: Error) => {
          if (this.client !== client) return;
          this.log("warn", `matter-server did not answer (${e.message}); connecting again`);
          this.lost(client);
          try {
            client.disconnect();
          } catch {
            // Already closed: that is what was wanted.
          }
        })
        .finally(() => {
          asking = false;
        });
    }, LIVENESS_EVERY_MS);
    this.beat.unref?.();
  }

  private lost(client: MatterClient): void {
    if (this.client !== client) return;
    this.client = null;
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
    this.log("warn", "lost the connection to matter-server; Matter devices cannot be reached until it is back, and the plugin connects again");
    this.events.onDown();
    this.schedule();
  }

  private schedule(): void {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, this.backoff);
    this.backoff = Math.min(10_000, this.backoff * 2);
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
    const c = this.client;
    this.client = null;
    c?.disconnect();
  }
}
