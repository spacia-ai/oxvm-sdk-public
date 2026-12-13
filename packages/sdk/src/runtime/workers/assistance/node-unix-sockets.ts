import type { AssistanceResult } from "../../protocol/assistance-reply.js";
import type { ProcessIO } from "./process-io.js";

export type TcpSocketInfo = Extract<AssistanceResult, { kind: "socket" }>;
export interface UnixSocketInfo {
  readonly kind: "unix";
  readonly fd: number;
  readonly connected: boolean;
}
export type SocketInfo = TcpSocketInfo | UnixSocketInfo;
export interface UnixListener {
  readonly kind: "unix";
  readonly fd: number;
  readonly boundPath: string;
}

/** Native Userspace can use the engine's Unix sockets. The System agent has its own TCP transport. */
export interface NodeUnixSockets {
  listen(path: string, backlog: number): Promise<UnixListener>;
  connect(path: string, signal: AbortSignal): Promise<UnixSocketInfo>;
  accept(listener: UnixListener): Promise<number>;
  close(listener: UnixListener): Promise<void>;
  address(fd: number): SocketInfo;
}

export type NodeSocketIO = Pick<ProcessIO, "call" | "callSync" | "retain"> & {
  readonly callRaw?: ProcessIO["call"];
  readonly unixSockets?: NodeUnixSockets;
};

export function isPipeName(value: unknown): value is string {
  return typeof value === "string" && !(Number(value) >= 0);
}
