import { createServer, request as createHttpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo, LookupFunction, Socket } from 'node:net';
import { connect as connectSocket } from 'node:net';
import type { Duplex } from 'node:stream';
import { DestinationError, resolvePublicAddresses } from './destination.js';

const MAX_PROXY_CONNECTIONS = 100;
const MAX_HTTP_REQUEST_BYTES = 2_000_000;
const MAX_HTTP_RESPONSE_BYTES = 25_000_000;
const MAX_TOTAL_RESPONSE_BYTES = 150_000_000;

export class SafeBrowserProxy {
  private readonly sockets = new Set<Socket>();
  private totalResponseBytes = 0;
  private readonly server = createServer((request, response) => {
    void this.forwardHttpRequest(request, response);
  });

  async start(): Promise<string> {
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    this.server.on('connect', (request, clientSocket, head) => {
      void this.openTunnel(request.url ?? '', clientSocket, head);
    });
    this.server.on('clientError', (_error, socket) => {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });

    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });

    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  private async forwardHttpRequest(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
  ): Promise<void> {
    if (this.sockets.size > MAX_PROXY_CONNECTIONS) {
      respond(response, 503);
      request.destroy();
      return;
    }

    let url: URL;
    try {
      url = new URL(request.url ?? '');
      if (url.protocol !== 'http:' || url.username || url.password || (url.port && url.port !== '80')) {
        throw new DestinationError('UNSAFE_DESTINATION');
      }
    } catch {
      respond(response, 403);
      request.destroy();
      return;
    }

    let addresses;
    try {
      addresses = await resolvePublicAddresses(url.hostname);
    } catch {
      respond(response, 403);
      request.destroy();
      return;
    }

    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (typeof options === 'object' && options.all) {
        callback(null, addresses);
        return;
      }
      const first = addresses[0];
      if (!first) {
        callback(new Error('ENOTFOUND'), '', 0);
        return;
      }
      callback(null, first.address, first.family);
    };
    const headers = copySafeRequestHeaders(request.headers, url.host);
    let bodyBytes = 0;
    const upstream = createHttpRequest(
      url,
      {
        method: request.method,
        headers,
        agent: false,
        lookup,
      },
      (upstreamResponse) => {
        const contentLength = Number(upstreamResponse.headers['content-length'] ?? 0);
        if (contentLength > MAX_HTTP_RESPONSE_BYTES) {
          upstreamResponse.destroy();
          respond(response, 413);
          return;
        }
        const responseHeaders = copySafeResponseHeaders(upstreamResponse.headers);
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, responseHeaders);
        let responseBytes = 0;
        upstreamResponse.on('data', (chunk: Buffer) => {
          responseBytes += chunk.length;
          this.totalResponseBytes += chunk.length;
          if (
            responseBytes > MAX_HTTP_RESPONSE_BYTES ||
            this.totalResponseBytes > MAX_TOTAL_RESPONSE_BYTES
          ) {
            upstreamResponse.destroy();
            response.destroy();
          }
        });
        upstreamResponse.pipe(response);
      },
    );

    upstream.on('error', () => respond(response, 502));
    request.on('data', (chunk: Buffer) => {
      bodyBytes += chunk.length;
      if (bodyBytes > MAX_HTTP_REQUEST_BYTES) {
        request.destroy();
        upstream.destroy();
        respond(response, 413);
      }
    });
    request.pipe(upstream);
  }

  private async openTunnel(
    authority: string,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> {
    if (this.sockets.size > MAX_PROXY_CONNECTIONS) {
      clientSocket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }

    let destination: URL;
    try {
      destination = new URL(`https://${authority}`);
      if (
        destination.username ||
        destination.password ||
        (destination.port && destination.port !== '443') ||
        (destination.protocol !== 'https:')
      ) {
        throw new DestinationError('UNSAFE_DESTINATION');
      }
    } catch {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }

    let addresses;
    try {
      addresses = await resolvePublicAddresses(destination.hostname);
    } catch {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }

    for (const address of addresses) {
      if (clientSocket.destroyed) return;
      const upstream = connectSocket({
        host: address.address,
        family: address.family,
        port: 443,
      });
      const connected = await new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => {
          upstream.destroy();
          resolve(false);
        }, 5000);
        upstream.once('connect', () => {
          clearTimeout(timeout);
          resolve(true);
        });
        upstream.once('error', () => {
          clearTimeout(timeout);
          resolve(false);
        });
      });
      if (!connected) continue;

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      let tunnelBytes = 0;
      upstream.on('data', (chunk: Buffer) => {
        tunnelBytes += chunk.length;
        this.totalResponseBytes += chunk.length;
        if (tunnelBytes > MAX_HTTP_RESPONSE_BYTES || this.totalResponseBytes > MAX_TOTAL_RESPONSE_BYTES) {
          clientSocket.destroy();
          upstream.destroy();
        }
      });
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
      clientSocket.once('error', () => upstream.destroy());
      upstream.once('error', () => clientSocket.destroy());
      clientSocket.once('close', () => upstream.destroy());
      upstream.once('close', () => clientSocket.destroy());
      return;
    }

    clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  }
}

function copySafeRequestHeaders(headers: IncomingHttpHeaders, host: string): Record<string, string | string[]> {
  const copied: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (
      value !== undefined &&
      ![
        'connection',
        'expect',
        'keep-alive',
        'proxy-authorization',
        'proxy-connection',
        'host',
        'upgrade',
      ].includes(name.toLowerCase())
    ) {
      copied[name] = value;
    }
  }
  copied.host = host;
  copied.connection = 'close';
  return copied;
}

function copySafeResponseHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const copied: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !['connection', 'keep-alive', 'proxy-connection'].includes(name.toLowerCase())) {
      copied[name] = value;
    }
  }
  copied.connection = 'close';
  return copied;
}

function respond(response: import('node:http').ServerResponse, status: number): void {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
  response.end(status === 403 ? 'Blocked destination' : 'Request failed');
}
