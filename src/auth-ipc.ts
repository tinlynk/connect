// SPDX-License-Identifier: MIT
import { chmod, lstat, mkdir } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type AuthAction, TokenAuthority } from "./auth.js";

const MAX_REQUEST_BYTES = 1024;
const MAX_RESPONSE_BYTES = 65536;
const TIMEOUT_MS = 15000;
const MAX_CONNECTIONS = 64;

export const DEFAULT_AUTH_SOCKET_PATH = join(homedir(), ".tinlynk", "connect", "auth-ipc", "authority.sock");

async function checkDirectory(path: string, privateDirectory: boolean): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() ||
      (stat.mode & (privateDirectory ? 0o077 : 0o022)) !== 0) {
    throw new Error(`unsafe auth IPC directory: ${path}; it must be owned by this user and not accessible to other users`);
  }
}

async function prepareDirectory(socketPath: string): Promise<void> {
  if (socketPath === DEFAULT_AUTH_SOCKET_PATH) {
    let path = homedir();
    await checkDirectory(path, false);
    for (const part of [".tinlynk", "connect", "auth-ipc"]) {
      path = join(path, part);
      await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await checkDirectory(path, part === "auth-ipc");
    }
  } else {
    await checkDirectory(dirname(socketPath), true);
  }
}

function isAction(value: unknown): value is AuthAction {
  return value === "create" || value === "rotate" || value === "revoke" || value === "list";
}

export async function startAuthIpc(auth: TokenAuthority, socketPath = DEFAULT_AUTH_SOCKET_PATH): Promise<{ close(): Promise<void> }> {
  await prepareDirectory(socketPath);
  const sockets = new Set<Socket>();
  const operations = new Set<Promise<void>>();
  let ready = false;
  let closing = false;
  const server = createServer((socket) => {
    socket.unref();
    if (closing || !ready || sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => { socket.destroy(); });
    const timer = setTimeout(() => socket.destroy(), TIMEOUT_MS);
    timer.unref();
    socket.on("close", () => clearTimeout(timer));
    let input = Buffer.alloc(0);
    let received = false;
    socket.on("data", (chunk: Buffer) => {
      if (received) {
        socket.destroy();
        return;
      }
      if (input.length + chunk.length > MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf(10);
      if (end < 0) return;
      received = true;
      if (end !== input.length - 1) {
        socket.destroy();
        return;
      }
      let action: AuthAction;
      let name: string | undefined;
      try {
        const request: unknown = JSON.parse(input.subarray(0, end).toString("utf8"));
        if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error();
        const record = request as Record<string, unknown>;
        if (Object.keys(record).some((key) => key !== "action" && key !== "name") ||
            !isAction(record.action) || (record.name !== undefined && typeof record.name !== "string")) throw new Error();
        action = record.action;
        name = record.name as string | undefined;
      } catch {
        socket.end(JSON.stringify({ ok: false, error: "invalid auth IPC request" }) + "\n");
        return;
      }
      const operation = auth.execute(action, name).then(
        (result) => { if (!socket.destroyed) socket.end(JSON.stringify({ ok: true, result }) + "\n"); },
        (error: unknown) => {
          if (!socket.destroyed) socket.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "auth command failed" }) + "\n");
        },
      );
      operations.add(operation);
      void operation.finally(() => operations.delete(operation));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      throw new Error(`auth IPC socket is in use: ${socketPath}; stop the other Connect process, or inspect and manually remove a stale socket only after confirming no authority is running`);
    }
    throw new Error(`could not start auth IPC at ${socketPath}: ${error.message}`);
  });
  server.unref();

  try {
    await chmod(socketPath, 0o600);
    // Loading after acquiring the socket prevents a stale pre-lock snapshot becoming authoritative.
    await auth.load();
    ready = true;
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  return {
    close(): Promise<void> {
      if (!closePromise) {
        closing = true;
        closePromise = (async () => {
          for (const socket of sockets) socket.destroy();
          await Promise.allSettled([...operations]);
          await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        })();
      }
      return closePromise;
    },
  };
}

export async function sendAuthCommand(action: AuthAction, name?: string, socketPath = DEFAULT_AUTH_SOCKET_PATH): Promise<string> {
  if (!isAction(action)) throw new Error("invalid token action");
  return new Promise<string>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let input = Buffer.alloc(0);
    let settled = false;
    let connected = false;
    const finish = (error?: Error, result?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result ?? "");
    };
    const timer = setTimeout(() => finish(new Error("auth IPC timed out; the command may have completed, verify token state before retrying")), TIMEOUT_MS);
    socket.on("connect", () => {
      connected = true;
      socket.write(JSON.stringify({ action, name }) + "\n");
    });
    socket.on("error", () => finish(new Error(connected
      ? "auth IPC connection failed; the command may have completed, verify token state before retrying"
      : "auth IPC unavailable; ensure Connect is running")));
    socket.on("close", () => finish(new Error("auth IPC closed without a response; the command may have completed, verify token state before retrying")));
    socket.on("data", (chunk: Buffer) => {
      if (input.length + chunk.length > MAX_RESPONSE_BYTES) {
        finish(new Error("auth IPC response exceeds size limit"));
        return;
      }
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf(10);
      if (end < 0) return;
      try {
        if (end !== input.length - 1) throw new Error();
        const response: unknown = JSON.parse(input.subarray(0, end).toString("utf8"));
        if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error();
        const record = response as Record<string, unknown>;
        if (record.ok === true && typeof record.result === "string") finish(undefined, record.result);
        else if (record.ok === false && typeof record.error === "string") finish(new Error(record.error));
        else throw new Error();
      } catch {
        finish(new Error("invalid auth IPC response; the command may have completed, verify token state before retrying"));
      }
    });
  });
}
