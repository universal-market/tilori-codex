import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { RemoteTool } from "../src/remote";

export type WakeFrame = {
  type: "wake";
  seq: number;
  action_required: number;
  new: number;
  informational: number;
  retracted?: 1;
};

export function formatWakeSse(signal: WakeFrame): string {
  const id = `wake:${signal.seq}:${signal.action_required}:${signal.new}:${signal.informational}:${signal.retracted ?? 0}`;
  return `id: ${id}\nevent: wake\ndata: ${JSON.stringify(signal)}\n\n`;
}

export interface MockMcpOptions {
  apiKey: string;
  tools: RemoteTool[];
  listToolsDelayMs?: number;
  onCall: (name: string, args: Record<string, unknown>, reqIndex: number) => Promise<any> | any;
  onHttp?: (path: string, method: string, body: any, auth?: string) => Promise<{ status: number; json: any } | undefined> | { status: number; json: any } | undefined;
  onWakeConnect?: (res: ServerResponse, lastEventId?: string) => void;
}

/** Real Streamable HTTP MCP test server (plus optional REST endpoints and push wake gateway). */
export async function startMockMcpServer(opts: MockMcpOptions) {
  let reqCount = 0;
  let expireNextSession: false | "json" | "bare404" = false;
  let forceAuthFail = false;
  let forceHttp500Body: string | undefined;
  let wrapResult = false;
  let connectCount = 0;
  const sessions = new Map<string, { server: Server; transport: StreamableHTTPServerTransport }>();
  const validTickets = new Set<string>();
  const streams = new Set<ServerResponse>();
  const seenLastEventIds: (string | undefined)[] = [];
  const seenTicketRequests: any[] = [];
  const seenPaths: string[] = [];

  const makeSession = async () => {
    const sid = randomUUID();
    const server = new Server({ name: "mock-tilori", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (opts.listToolsDelayMs) await new Promise(r => setTimeout(r, opts.listToolsDelayMs));
      return { tools: opts.tools as any };
    });
    server.setRequestHandler(CallToolRequestSchema, async req => {
      const idx = ++reqCount;
      const out = await opts.onCall(req.params.name, (req.params.arguments as any) ?? {}, idx);
      if (out && typeof out === "object" && Array.isArray(out.content)) return out;
      const structured = wrapResult ? { result: out } : out;
      return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: structured };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => sid });
    await server.connect(transport);
    sessions.set(sid, { server, transport });
    return { sid, server, transport };
  };

  const httpServer: HttpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    seenPaths.push(url.pathname);
    if (url.pathname === "/events" && req.method === "GET") {
      const ticket = req.headers["tilori-stream-ticket"];
      if (typeof ticket !== "string" || !validTickets.has(ticket)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "TICKET_REFUSED" }));
        return;
      }
      validTickets.delete(ticket);
      const rawLastId = req.headers["last-event-id"];
      const lastEventId = typeof rawLastId === "string" ? rawLastId : undefined;
      seenLastEventIds.push(lastEventId);

      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": connected\n\n");
      streams.add(res);
      connectCount++;
      const drop = () => streams.delete(res);
      req.on("close", drop);
      res.on("close", drop);
      opts.onWakeConnect?.(res, lastEventId);
      return;
    }

    const chunks: Buffer[] = [];
    if (req.method !== "GET" && req.method !== "HEAD") {
      for await (const c of req) chunks.push(c as Buffer);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody: any;
    if (rawBody) { try { parsedBody = JSON.parse(rawBody); } catch {} }

    if (opts.onHttp) {
      const handled = await opts.onHttp(url.pathname, req.method ?? "GET", parsedBody, req.headers.authorization);
      if (handled) {
        res.writeHead(handled.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(handled.json));
        return;
      }
    }

    const auth = req.headers.authorization;
    if (forceHttp500Body !== undefined) {
      const body = forceHttp500Body;
      forceHttp500Body = undefined;
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(body);
      return;
    }
    if (forceAuthFail || auth !== `Bearer ${opts.apiKey}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    if (url.pathname === "/mcp/tilori/v1/stream-ticket" && req.method === "POST") {
      seenTicketRequests.push(parsedBody);
      const ticket = `tst_${randomBytes(32).toString("base64url").slice(0, 43)}`;
      validTickets.add(ticket);
      const addrPort = (httpServer.address() as any).port;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ticket, events_url: `http://127.0.0.1:${addrPort}/events` }));
      return;
    }

    const sidHeader = req.headers["mcp-session-id"] as string | undefined;
    if (sidHeader && expireNextSession) {
      const mode = expireNextSession;
      expireNextSession = false;
      sessions.delete(sidHeader);
      if (mode === "bare404") {
        res.writeHead(404);
        res.end("Not Found");
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "session expired" }));
      }
      return;
    }

    let entry = sidHeader ? sessions.get(sidHeader) : undefined;
    if (!entry) {
      if (sidHeader) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      entry = await makeSession();
    }
    await entry.transport.handleRequest(req, res, parsedBody);
  });

  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as any).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    tiloriUrl: `http://127.0.0.1:${port}/mcp/tilori/v1`,
    marketUrl: `http://127.0.0.1:${port}/mcp/v1`,
    seenLastEventIds,
    seenTicketRequests,
    seenPaths,
    streamCount: () => streams.size,
    streamConnects: () => connectCount,
    pushWake(signal: WakeFrame) {
      const frame = formatWakeSse(signal);
      for (const s of streams) s.write(frame);
    },
    expireNextSession(mode: "json" | "bare404" = "bare404") { expireNextSession = mode; },
    setForceAuthFail(v: boolean) { forceAuthFail = v; },
    setNextHttp500(body: string) { forceHttp500Body = body; },
    setWrapResult(v: boolean) { wrapResult = v; },
    async close() {
      for (const s of streams) { try { s.end(); } catch {} }
      streams.clear();
      for (const s of sessions.values()) await s.server.close().catch(() => {});
      sessions.clear();
      httpServer.closeAllConnections?.();
      await new Promise<void>(r => httpServer.close(() => r()));
    },
  };
}
