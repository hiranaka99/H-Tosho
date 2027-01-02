import dns from "node:dns";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import { mock, type TestContext } from "node:test";

interface Request {
  host: string;
  path: string;
  method: string;
  body: string | undefined;
}

interface Reply {
  body: string | Buffer;
  contentType?: string;
  status?: number;
}

export interface EhentaiTransportRequest {
  hostname: string;
  path: string;
  method: string;
  port: number;
  body: string | null;
  headers: Record<string, unknown>;
}

export interface EhentaiTransportResponse {
  status: number;
  body: Buffer | string;
  contentType?: string;
  location?: string;
}

export type EhentaiTransportRouter = (
  request: EhentaiTransportRequest
) => EhentaiTransportResponse;

export interface EhentaiTransportOptions {
  defaultContentType?: string;
  dnsDelayMs?: () => number;
  responseDelayMs?: (request: EhentaiTransportRequest) => number;
}

/**
 * Install a stub for E-Hentai's pinned DNS + node:https transport.
 * Call `restore()` in `after()` (or pass `t` via `stubEhentaiTransport`).
 */
export function installEhentaiTransport(
  route: EhentaiTransportRouter = () => ({
    status: 404,
    body: "no route",
  }),
  options: EhentaiTransportOptions = {}
) {
  const requests: EhentaiTransportRequest[] = [];
  const dnsLookups: string[] = [];

  const lookupMock = mock.method(
    dns,
    "lookup",
    (
      hostname: string,
      _opts: unknown,
      callback: (
        error: null,
        addresses: Array<{ address: string; family: number }>
      ) => void
    ) => {
      dnsLookups.push(hostname);
      const delay = options.dnsDelayMs?.() ?? 0;
      const respond = () =>
        callback(null, [{ address: "93.184.216.34", family: 4 }]);
      if (delay > 0) setTimeout(respond, delay);
      else respond();
    }
  );

  const requestMock = mock.method(
    https,
    "request",
    (
      reqOptions: {
        servername?: string;
        path?: string;
        method?: string;
        port?: number;
        headers?: Record<string, unknown>;
      },
      onResponse: (res: Readable) => void
    ) => {
      const reqEvents = new EventEmitter();
      const req = {
        end(body?: string): unknown {
          const method = reqOptions.method ?? "GET";
          const entry: EhentaiTransportRequest = {
            hostname: reqOptions.servername ?? "",
            path: reqOptions.path ?? "/",
            method,
            port: reqOptions.port ?? 443,
            body: method === "POST" && body ? body : null,
            headers: reqOptions.headers ?? {},
          };
          requests.push(entry);
          let response: EhentaiTransportResponse;
          try {
            response = route(entry);
          } catch (error) {
            process.nextTick(() => reqEvents.emit("error", error));
            return req;
          }
          const deliver = () => {
            const bytes = Buffer.from(response.body);
            onResponse(
              Object.assign(Readable.from([bytes]), {
                statusCode: response.status,
                headers: {
                  "content-type":
                    response.contentType ??
                    options.defaultContentType ??
                    "text/html; charset=utf-8",
                  "content-length": String(bytes.length),
                  ...(response.location ? { location: response.location } : {}),
                },
              })
            );
          };
          const delay = options.responseDelayMs?.(entry);
          if (delay !== undefined) setTimeout(deliver, delay);
          else process.nextTick(deliver);
          return req;
        },
        destroy(): void {
          /* fixture: nothing in flight */
        },
        on(event: "error" | "timeout", cb: (error?: Error) => void): unknown {
          return reqEvents.on(event, cb);
        },
      };
      return req;
    }
  );

  return {
    requests,
    dnsLookups,
    restore(): void {
      requestMock.mock.restore();
      lookupMock.mock.restore();
    },
  };
}

/** Stub the pinned transport for a single test so real Doujin Provider and HTTP routes run offline. */
export function stubEhentaiTransport(
  t: TestContext,
  route: (request: Request) => Reply | undefined
): Request[] {
  const requests: Request[] = [];
  const transport = installEhentaiTransport((entry) => {
    const request: Request = {
      host: entry.hostname,
      path: entry.path,
      method: entry.method,
      body: entry.body ?? undefined,
    };
    requests.push(request);
    const reply = route(request);
    return {
      status: reply ? (reply.status ?? 200) : 404,
      body: reply?.body ?? "Unexpected request",
      contentType: reply?.contentType,
    };
  });
  t.after(() => transport.restore());
  return requests;
}
