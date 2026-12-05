import { test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";

// The injected side's own connection handling, run for real.
//
// It cannot be loaded into Messages.app in a test, and does not need to be:
// what is exercised here is the dial loop, and that only waits for three class
// names to exist before it starts. A stand-in process that declares those
// names and runs a main loop is enough of a host for it. No IMCore is loaded,
// so nothing here can reach a real account.
//
// The library is compiled for the machine's own architecture rather than the
// arm64e the app needs, because only Apple's own binaries may run as arm64e.

const NATIVE = resolve(import.meta.dir, "..", "native");
const ARCH = process.arch === "arm64" ? "arm64" : "x86_64";

const HOST_SOURCE = `
#import <Foundation/Foundation.h>
@interface IMChatRegistry : NSObject @end
@implementation IMChatRegistry @end
@interface IMChat : NSObject @end
@implementation IMChat @end
@interface IMMessage : NSObject @end
@implementation IMMessage @end
int main(void) {
  @autoreleasepool { [[NSRunLoop mainRunLoop] run]; dispatch_main(); }
  return 0;
}
`;

let dir = "";
let dylib = "";
let host = "";

beforeAll(() => {
  dir = fs.mkdtempSync(join(os.tmpdir(), "imb-native-"));
  const build = join(dir, "build");
  execFileSync("make", ["-C", NATIVE, `ARCHS=-arch ${ARCH}`, `BUILD_DIR=${build}`], {
    stdio: "pipe",
  });
  dylib = join(build, "imcore-bridge.dylib");
  const source = join(dir, "host.m");
  fs.writeFileSync(source, HOST_SOURCE);
  host = join(dir, "host");
  execFileSync(
    "clang",
    ["-fobjc-arc", "-arch", ARCH, "-framework", "Foundation", "-o", host, source],
    { stdio: "pipe" },
  );
}, 120_000);

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.reverse()) fn();
  cleanups = [];
});

/** Starts the stand-in app with the library loaded, dialling `socketPath`. */
function startApp(socketPath: string): ChildProcess {
  const child = spawn(host, [], {
    env: { ...process.env, DYLD_INSERT_LIBRARIES: dylib, IMCORE_BRIDGE_SOCKET: socketPath },
    stdio: "ignore",
  });
  cleanups.push(() => void child.kill("SIGKILL"));
  return child;
}

/** How the app ended, or null while it is still running. */
function ending(child: ChildProcess): string | null {
  if (child.exitCode === null && child.signalCode === null) return null;
  return child.signalCode ?? `exit ${child.exitCode}`;
}

interface Listener {
  /** Resolves with the next connection once its hello has arrived. */
  next(): Promise<net.Socket>;
  close(): void;
}

function listen(socketPath: string): Promise<Listener> {
  const arrived: net.Socket[] = [];
  let waiting: ((socket: net.Socket) => void) | undefined;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (chunk) => {
      // The first thing on every connection is the hello.
      expect(chunk.toString()).toContain('"event":"hello"');
      if (waiting) {
        const resolveNext = waiting;
        waiting = undefined;
        resolveNext(socket);
      } else {
        arrived.push(socket);
      }
    });
  });
  cleanups.push(() => void server.close());
  return new Promise((resolveListening) => {
    server.listen(socketPath, () =>
      resolveListening({
        next: () => {
          const ready = arrived.shift();
          if (ready) return Promise.resolve(ready);
          return new Promise((resolveNext) => {
            waiting = resolveNext;
          });
        },
        close: () => void server.close(),
      }),
    );
  });
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a host that hangs up with answers still unwritten does not take the app down", async () => {
  // The write that follows a hang-up used to raise SIGPIPE, whose default
  // action ends the process. Inside Messages.app that closed the user's app
  // whenever a host exited mid-request, and the next host found nothing to
  // adopt.
  const socketPath = join(dir, "hangup.sock");
  const listener = await listen(socketPath);
  const app = startApp(socketPath);
  const first = await listener.next();

  // Far more requests than can be answered before the hang-up lands, so some
  // answer is always written to a host that has gone.
  const requests = Array.from(
    { length: 5_000 },
    (_, id) => `${JSON.stringify({ id, method: "no-such-method" })}\n`,
  ).join("");
  await new Promise<void>((flushed) => first.write(requests, () => flushed()));
  first.destroy();

  // Still running, and still serving: it dials straight back in.
  const second = await Promise.race([
    listener.next(),
    new Promise<null>((gone) => app.once("exit", () => gone(null))),
  ]);
  await pause(200);
  expect(ending(app)).toBeNull();
  expect(second).not.toBeNull();
  second?.destroy();
}, 30_000);

test("a host that binds after a long absence is met as it arrives", async () => {
  // With nobody listening the dial loop backs off, to five seconds between
  // attempts. A host that starts then must not wait for the next attempt:
  // binding the socket changes its directory, and that is watched.
  const socketPath = join(dir, "late.sock");
  const app = startApp(socketPath);

  // Four seconds in, a loop on the timer alone has just dialled and will not
  // dial again for another four.
  await pause(4_000);
  const bound = performance.now();
  const listener = await listen(socketPath);
  const socket = await listener.next();
  const waited = performance.now() - bound;

  expect(waited).toBeLessThan(1_000);
  expect(ending(app)).toBeNull();
  socket.destroy();
}, 30_000);

test("a Messages started after the socket file was deleted still reaches the host", async () => {
  // Deleting the file leaves the host's server bound to an inode nothing can
  // dial by name. The app already connected keeps its connection; the next
  // one, after a relaunch, used to dial a missing path until the host
  // restarted. The host now binds the path again.
  const { ImcoreBridge } = await import("../src/client.js");
  const socketPath = join(dir, "deleted.sock");
  const bridge = await ImcoreBridge.listenOnly({ socketPath, socketCheckMs: 100 });
  cleanups.push(() => void bridge.close());
  const connected = () =>
    new Promise<void>((resolve) => bridge.once("connected", () => resolve()));

  const first = startApp(socketPath);
  await connected();
  fs.unlinkSync(socketPath);
  await pause(500);
  first.kill("SIGKILL");

  const arrived = connected();
  startApp(socketPath);
  const reached = await Promise.race([arrived.then(() => true), pause(8_000).then(() => false)]);
  expect(reached).toBe(true);
}, 30_000);
