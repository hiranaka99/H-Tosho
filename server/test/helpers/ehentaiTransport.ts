import dns from "node:dns";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";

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

/** Stub the pinned transport so the real Doujin Provider and HTTP routes can run offline. */
export function stubEhentaiTransport(
  t: TestContext,
  route: (request: Request) => Reply | undefined
): Request[] {
  const requests: Request[] = [];
  t.mock.method(
    dns,
    "lookup",
    (
      _host: string,
      _options: unknown,
      callback: (
        error: null,
        addresses: { address: string; family: number }[]
      ) => void
    ) => {
      callback(null, [{ address: "93.184.216.34", family: 4 }]);
    }
  );
  t.mock.method(
    https,
    "request",
    (
      options: { servername: string; path: string; method: string },
      onResponse: (response: Readable) => void
    ) => {
      const request = Object.assign(new EventEmitter(), {
        end(body?: string) {
          const entry = {
            host: options.servername,
            path: options.path,
            method: options.method,
            body,
          };
          requests.push(entry);
          const reply = route(entry);
          const bytes = Buffer.from(reply?.body ?? "Unexpected request");
          const response = Object.assign(Readable.from([bytes]), {
            statusCode: reply ? (reply.status ?? 200) : 404,
            headers: {
              "content-type": reply?.contentType ?? "text/html; charset=utf-8",
              "content-length": String(bytes.length),
            },
          });
          process.nextTick(() => onResponse(response));
        },
        destroy() {},
      });
      return request;
    }
  );
  return requests;
}
