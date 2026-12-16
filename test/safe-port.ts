/**
 * Test preload: keeps ephemeral `listen(0)` binds off ports that undici refuses to fetch.
 *
 * This host's dynamic TCP range starts at 1024 (1024-15000), so an OS-assigned port can land on
 * one of undici's blocked ports (6000, 6665-6669, 6679, 6697, ...). `fetch` then throws
 * `fetch failed: bad port` even though the server is perfectly healthy, which shows up as a rare
 * flake across the 40+ loopback servers the suite spins up. Rebinding on a safe port removes the
 * luck without touching any assertion.
 *
 * Loaded with `node --import ./dist/test/safe-port.js --test ...`; servers with an `upgrade`
 * listener (WebSocketServer internals) are left alone because nothing there goes through fetch.
 */
import http from "node:http";

const BLOCKED_PORTS = new Set<number>([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

const MAX_REBINDS = 25;

function wantsEphemeralPort(args: readonly unknown[]): boolean {
  const first = args[0];
  if (typeof first === "number") return first === 0;
  if (first && typeof first === "object" && "port" in first) {
    return (first as { port?: unknown }).port === 0;
  }
  return false;
}

const originalListen = http.Server.prototype.listen;

type ListenCallback = (...args: unknown[]) => void;

function patchedListen(this: http.Server, ...args: unknown[]): http.Server {
  if (!wantsEphemeralPort(args) || this.listenerCount("upgrade") > 0) {
    return originalListen.apply(this, args as never);
  }
  const callbackIndex = args.findIndex((value) => typeof value === "function");
  const userCallback = callbackIndex >= 0 ? (args[callbackIndex] as ListenCallback) : undefined;
  const listenArgs = callbackIndex >= 0 ? args.filter((_, index) => index !== callbackIndex) : args;
  let rebinds = 0;
  const attempt = (): void => {
    const onListening = (): void => {
      const address = this.address();
      const port = address && typeof address === "object" ? address.port : undefined;
      if (typeof port === "number" && BLOCKED_PORTS.has(port) && rebinds < MAX_REBINDS) {
        rebinds += 1;
        this.close(() => attempt());
        return;
      }
      if (userCallback) userCallback.call(this);
    };
    originalListen.apply(this, [...listenArgs, onListening] as never);
  };
  attempt();
  return this;
}

http.Server.prototype.listen = patchedListen as unknown as typeof http.Server.prototype.listen;

export {};
