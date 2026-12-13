import { LinuxError, protocol } from "../../js-process/codec.js";
import { files } from "../../js-process/file-operations.js";
import { streamSocket } from "../../js-process/sockets.js";
import type { LinuxClient } from "../../js-process/transport.js";
import { linuxErrnoCode } from "../../linux-errno.js";
import { nodeResult } from "../assistance/node-file-operations.js";
import type { NodeUnixSockets, UnixListener } from "../assistance/node-unix-sockets.js";

function nodeSocketError(error: unknown, syscall: string, path: string): never {
  if (!(error instanceof LinuxError)) throw error;
  return nodeResult({ kind: "error", errno: error.errno, code: linuxErrnoCode(error.errno), syscall, path, destination: null });
}

export function createNativeUnixSockets(client: Pick<LinuxClient, "call" | "sync">): NodeUnixSockets {
  async function close(fd: number, path?: string): Promise<void> {
    try {
      if (path !== undefined && !path.startsWith("\0")) {
        try { await client.call(files.unlink(path, false)); }
        catch (error) { if (!(error instanceof LinuxError)) throw error; }
      }
    } finally { await client.call(files.close(fd)); }
  }

  return {
    async listen(path, backlog) {
      const fd = await client.call(streamSocket.socket("unix")).catch((error: unknown) => nodeSocketError(error, "listen", path));
      let boundPath: string | undefined;
      try {
        await client.call(streamSocket.bind(fd, { family: "unix", path }));
        boundPath = path;
        const address = await client.call(streamSocket.address(fd, false));
        if (address.family !== "unix" || address.path === "") protocol("Linux did not return a named Unix listener");
        boundPath = address.path;
        await client.call(streamSocket.listen(fd, backlog));
        return { kind: "unix", fd, boundPath };
      } catch (error) { await close(fd, boundPath); return nodeSocketError(error, "listen", path); }
    },
    async connect(path, signal) {
      signal.throwIfAborted();
      const fd = await client.call(streamSocket.socket("unix")).catch((error: unknown) => nodeSocketError(error, "connect", path));
      try {
        await client.call(streamSocket.connect(fd, { family: "unix", path }), signal);
        signal.throwIfAborted();
        return { kind: "unix", fd, connected: true };
      } catch (error) { await close(fd); return nodeSocketError(error, "connect", path); }
    },
    async accept(listener: UnixListener) {
      try { return await client.call(streamSocket.accept(listener.fd)); }
      catch (error) { return nodeSocketError(error, "accept", listener.boundPath); }
    },
    close: listener => close(listener.fd, listener.boundPath),
    address(fd) {
      const local = client.sync(streamSocket.address(fd, false));
      let peer;
      try { peer = client.sync(streamSocket.address(fd, true)); }
      catch (error) { if (!(error instanceof LinuxError) || error.errno !== 107) throw error; }
      if (local.family === "unix") {
        if (peer !== undefined && peer.family !== "unix") protocol("Linux changed socket family");
        return { kind: "unix", fd, connected: peer !== undefined };
      }
      if (peer?.family === "unix") protocol("Linux changed socket family");
      return { kind: "socket", fd, local: { address: local.address, port: local.port },
        peer: peer === undefined ? null : { address: peer.address, port: peer.port } };
    },
  };
}
