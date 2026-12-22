/**
 * Preloaded into a server process: no connection leaves this machine. Each
 * attempt hangs without an answer and its host is sent to the parent, as is
 * the port the server listens on. A host the parent sends back fails instead,
 * its hanging connections included.
 */
import net from "node:net";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

/** `connect` takes options, a port and host, or Node's own array of both. */
function hostOf(args: unknown[]): string {
  const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === "object" && first !== null)
    return "host" in first && typeof first.host === "string"
      ? first.host
      : "localhost";
  return typeof args[1] === "string" ? args[1] : "localhost";
}

const hanging = new Map<net.Socket, string>();
const failing = new Set<unknown>();
const fail = (socket: net.Socket) => socket.destroy(new Error("No network"));
process.on("message", (host) => {
  failing.add(host);
  for (const [socket, to] of hanging) if (to === host) fail(socket);
});
// Listening for messages must not keep the server running.
process.channel?.unref();

const connect = Reflect.get(net.Socket.prototype, "connect");
Reflect.set(
  net.Socket.prototype,
  "connect",
  function (this: net.Socket, ...args: unknown[]) {
    const host = hostOf(args);
    if (LOOPBACK.has(host)) return Reflect.apply(connect, this, args);
    process.send?.({ outside: host });
    hanging.set(this, host);
    this.once("close", () => hanging.delete(this));
    if (failing.has(host)) process.nextTick(() => fail(this));
    return this;
  }
);

const listen = Reflect.get(net.Server.prototype, "listen");
Reflect.set(
  net.Server.prototype,
  "listen",
  function (this: net.Server, ...args: unknown[]) {
    this.once("listening", () => {
      const address = this.address();
      if (typeof address === "object" && address)
        process.send?.({ port: address.port });
    });
    return Reflect.apply(listen, this, args);
  }
);
