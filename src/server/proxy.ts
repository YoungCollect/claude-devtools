import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { sniffSse, SseParser } from '../core/sse.js';
import type { SseFrame, TransportRecord } from '../core/types.js';

/**
 * Hop-by-hop headers must not be forwarded — Node manages framing itself, and
 * passing `transfer-encoding` through corrupts the response.
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

export interface ProxyHooks {
  /** Request line + headers seen; body not yet complete. */
  onRequestStart(record: TransportRecord): void;
  /** Request body fully received and parsed. */
  onRequestBody(record: TransportRecord): void;
  /** Upstream response headers received. */
  onResponseStart(record: TransportRecord): void;
  /** One or more SSE frames forwarded to the client. */
  onStreamFrames(record: TransportRecord, frames: SseFrame[]): void;
  /** Exchange finished (or failed — check `record.error`). */
  onComplete(record: TransportRecord): void;
}

export interface ProxyOptions {
  /** Anthropic-compatible origin receiving all Claude Code traffic. */
  upstream: string;
  codexUpstream?: string;
  host: string;
  port: number;
  hooks: ProxyHooks;
}

export function createProxy(options: ProxyOptions): http.Server {
  // Keep-alive matters: Claude Code fires many requests per turn and a fresh
  // TLS handshake each time would show up as latency we invented ourselves.
  const claude = new URL(options.upstream);
  const codexUpstreams = new Map<string, URL>([
    ['api', new URL('https://api.openai.com/v1')],
    ['chatgpt', new URL('https://chatgpt.com/backend-api/codex')],
  ]);
  if (options.codexUpstream) codexUpstreams.set('custom', new URL(options.codexUpstream));
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

  const server = http.createServer((req, res) => {
    req.socket.setNoDelay(true);
    const path = req.url ?? '/';
    let upstreamUrl = claude;
    let wirePath = path;
    const codex = path.startsWith('/codex/');
    if (codex) {
      const match = /^\/codex\/([^/?]+)(\/.*)$/.exec(path);
      const target = match && codexUpstreams.get(match[1] ?? '');
      if (!target || !match?.[2]) {
        res.writeHead(404).end('Unknown Codex capture route');
        return;
      }
      upstreamUrl = target;
      wirePath = match[2];
    }

    const isTls = upstreamUrl.protocol === 'https:';
    const transport = isTls ? https : http;
    const upstreamPath = joinPath(upstreamUrl.pathname, wirePath);

    const record: TransportRecord = {
      id: randomUUID(),
      provider: codex ? 'openai' : 'unknown',
      kind: 'other',
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      // The address the request is actually sent to, assembled from the same
      // path that goes on the wire. Resolving the request path against the
      // upstream as a URL base instead would silently drop a base path — an
      // upstream of `https://openrouter.ai/api` would be recorded as
      // `https://openrouter.ai/v1/…` while the socket carried `/api/v1/…`, and
      // the Inspector would be naming a URL that was never requested.
      url: `${upstreamUrl.origin}${upstreamPath}`,
      requestHeaders: flattenHeaders(req.headers),
      isStream: false,
      sseFrames: [],
      timing: { startedAt: Date.now() },
      requestBytes: 0,
      responseBytes: 0,
    };
    options.hooks.onRequestStart(record);

    let flushCapture: ((t: number) => void) | undefined;
    const complete = (error?: string) => {
      if (record.timing.endedAt !== undefined) return;
      record.error = error;
      record.timing.endedAt = Date.now();
      flushCapture?.(record.timing.endedAt);
      options.hooks.onComplete(record);
    };

    const upstreamReq = transport.request(
      {
        protocol: upstreamUrl.protocol,
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || (isTls ? 443 : 80),
        method: req.method,
        path: upstreamPath,
        headers: buildUpstreamHeaders(req.headers, upstreamUrl.host),
        agent: isTls ? httpsAgent : httpAgent,
      },
      (upstreamRes) => {
        upstreamRes.socket?.setNoDelay(true);
        record.timing.ttfbAt = Date.now();
        record.status = upstreamRes.statusCode;
        record.statusText = upstreamRes.statusMessage;
        record.responseHeaders = flattenHeaders(upstreamRes.headers);
        const mediaType = upstreamRes.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
        record.isStream = mediaType === 'text/event-stream';
        options.hooks.onResponseStart(record);

        res.writeHead(upstreamRes.statusCode ?? 502, filterHeaders(upstreamRes.headers));
        res.flushHeaders();

        let parser = record.isStream ? new SseParser() : undefined;
        let sniff = codex && !parser && (!mediaType || mediaType === 'text/plain' || mediaType === 'application/octet-stream');
        const bodyChunks: Buffer[] = [];
        const emit = (frames: SseFrame[]) => {
          if (frames.length === 0) return;
          record.sseFrames.push(...frames);
          options.hooks.onStreamFrames(record, frames);
        };

        flushCapture = (t) => {
          if (parser) {
            emit(parser.end(t));
          } else if (bodyChunks.length) {
            record.responseBodyRaw = Buffer.concat(bodyChunks).toString('utf8');
            record.responseBody = tryParseJson(record.responseBodyRaw);
          }
        };

        upstreamRes.on('data', (chunk: Buffer) => {
          if (record.timing.endedAt !== undefined) return;
          res.write(chunk);
          record.responseBytes += chunk.length;
          const t = Date.now();
          if (parser) {
            emit(parser.pushBytes(chunk, t));
            return;
          }

          bodyChunks.push(chunk);
          if (!sniff) return;
          const bytes = Math.min(record.responseBytes, 64);
          // A partial UTF-8 BOM needs up to three bytes before it can be recognised.
          if (bytes < 3 && bodyChunks[0]?.[0] === 0xef) return;
          const detected = sniffSse(Buffer.concat(bodyChunks, bytes).toString('utf8'));
          if (detected === undefined && record.responseBytes < 64) return;
          sniff = false;
          if (detected) {
            record.isStream = true;
            parser = new SseParser();
            for (const buffered of bodyChunks) emit(parser.pushBytes(buffered, t));
            bodyChunks.length = 0;
          }
        });

        upstreamRes.on('end', () => {
          res.end();
          complete();
        });

        upstreamRes.on('error', (error: Error) => {
          res.end();
          complete('upstream response: ' + error.message);
        });
      },
    );

    upstreamReq.on('error', (error: Error) => {
      if (res.headersSent) {
        // The agent is already reading a response — very likely an open SSE
        // stream. Appending a JSON error object to it would hand the client a
        // malformed frame on top of whatever went wrong upstream, so the
        // connection just ends and the failure lives on the record instead.
        res.end();
      } else {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ error: { type: 'claude_devtools_proxy_error', message: error.message } }),
        );
      }
      complete('upstream request: ' + error.message);
    });

    // Tee the request body: pipe carries it upstream unbuffered while a second
    // listener collects a copy for the inspector.
    const requestChunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      requestChunks.push(chunk);
      record.requestBytes += chunk.length;
    });
    req.on('end', () => {
      if (requestChunks.length > 0) {
        const text = Buffer.concat(requestChunks).toString('utf8');
        record.requestBodyRaw = text;
        record.requestBody = tryParseJson(text);
      }
      options.hooks.onRequestBody(record);
    });
    req.on('error', () => upstreamReq.destroy());
    res.on('close', () => {
      if (record.timing.endedAt === undefined) {
        // The agent hung up mid-stream (Esc in Claude Code). Record it as a
        // real outcome rather than leaving the request pending forever.
        complete('client aborted');
        upstreamReq.destroy();
      }
    });

    req.pipe(upstreamReq);
  });

  server.once('close', () => {
    httpAgent.destroy();
    httpsAgent.destroy();
  });
  server.listen(options.port, options.host);
  return server;
}

export function serverPort(server: http.Server): number {
  const address = server.address() as AddressInfo | null;
  return address?.port ?? 0;
}

function buildUpstreamHeaders(
  headers: http.IncomingHttpHeaders,
  upstreamHost: string,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (key === 'x-claude-devtools-launch-id' || HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  out.host = upstreamHost;
  // Compressed bodies would have to be inflated before they could be inspected.
  // For a loopback devtool the bandwidth is free and identity keeps Raw honest.
  out['accept-encoding'] = 'identity';
  return out;
}

function filterHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

function flattenHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** `https://host/base` + `/v1/messages` → `/base/v1/messages`. */
function joinPath(basePath: string, requestPath: string): string {
  const base = basePath.replace(/\/$/, '');
  if (!base) return requestPath;
  return `${base}${requestPath}`;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
