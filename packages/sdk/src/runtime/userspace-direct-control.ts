import { serializeUnknownError, VMError } from "./errors.js";
import { postCounted, type AttentionCounter } from "./host-attention.js";
import {
  controlResponseDecoders,
  decodeControlIncoming,
  decodeRequestId,
  PROTOCOL_VERSION,
  type ControlOperations,
  type ControlRequest,
} from "./protocol.js";
import { SnapshotEvents } from "./snapshot-events.js";
import { UserspaceSnapshotControl } from "./userspace-snapshot-control.js";
import { WorkerClient } from "./worker-client.js";

/**
 * Direct Userspace checkpoint and snapshot coordinator over `oxidevm-userspace`.
 * Eliminates spawning the 1,300-line System `control.worker.ts` and its per-RPC relay hop while
 * exposing the exact `WorkerClient<ControlOperations>` boundary expected by `SnapshotObserver`,
 * `RuntimeSnapshots`, and `UserspaceManagedSession`.
 */
export function createDirectUserspaceControl(
  worker: Worker,
  attention: AttentionCounter | null,
  snapshotPort: MessagePort | undefined,
): WorkerClient<ControlOperations> {
  const target = new EventTarget();
  const events = new SnapshotEvents();
  const post = (message: unknown, transfer: Transferable[]): void => {
    postCounted(attention, () => { worker.postMessage(message, transfer); });
  };
  const checkpoints = snapshotPort === undefined
    ? undefined
    : new UserspaceSnapshotControl({ postMessage: post }, snapshotPort, event => { events.broadcast(event); });
  let closed = false;

  const requireCheckpoints = (): UserspaceSnapshotControl => {
    if (checkpoints === undefined) {
      throw new VMError("FEATURE_NOT_AVAILABLE", "Native Userspace restore points are unavailable");
    }
    return checkpoints;
  };

  const reply = (payload: unknown): void => {
    if (closed) return;
    queueMicrotask(() => {
      if (!closed) target.dispatchEvent(new MessageEvent("message", { data: payload }));
    });
  };

  const onWorkerFailure = (event: Event): void => {
    if (closed) return;
    closed = true;
    const error = new VMError("PROTOCOL_ERROR", "Userspace execution worker failed", {
      reason: event.type === "messageerror" ? "message-clone-failed" : "worker-failed",
    });
    checkpoints?.close(error);
    events.close();
    target.dispatchEvent(new Event(event.type));
  };
  worker.addEventListener("error", onWorkerFailure);
  worker.addEventListener("messageerror", onWorkerFailure);

  const handle = async (request: ControlRequest): Promise<unknown> => {
    if (request.type === "configure-userspace-checkpoints") {
      return requireCheckpoints().request(request.id, "configure", { mount: request.mount, destination: request.destination });
    }
    if (request.type === "start-userspace-cold") {
      return requireCheckpoints().request(request.id, "cold-start", request.directReady === true ? { directReady: true } : { sourceId: request.sourceId });
    }
    if (request.type === "prepare-image") {
      return requireCheckpoints().request(request.id, "prepare-image", { reason: request.reason ?? "repair" });
    }
    if (request.type === "restore-userspace-checkpoint") {
      return requireCheckpoints().request(request.id, "restore", {
        snapshot: request.snapshot,
        ...(request.startup === undefined ? {} : { startup: request.startup }),
        ...(request.initialStart === undefined ? {} : { initialStart: request.initialStart }),
        ...(request.replacedId === undefined ? {} : { replacedId: request.replacedId }),
      });
    }
    if (request.type === "flush-userspace") {
      return requireCheckpoints().request(request.id, "flush", undefined);
    }
    if (request.type === "snapshot") {
      return (await requireCheckpoints().capture(request.id, {
        kind: request.kind ?? (request.label === undefined ? "automatic" : "named"),
        ...(request.label === undefined ? {} : { label: request.label }),
      })).snapshot;
    }
    if (request.type === "snapshot-events") {
      events.listen(request.port);
      return undefined;
    }
    if (request.type === "auto-save-configure") {
      requireCheckpoints().configureAutoSave(request.enabled);
      return undefined;
    }
    if (request.type === "auto-save-hint") {
      requireCheckpoints().hint(request.hint);
      return undefined;
    }
    if (request.type === "snapshot-app-data") {
      return requireCheckpoints().request(request.id, "app-data", { data: request.data });
    }
    if (request.type === "restore") {
      return requireCheckpoints().request(request.id, "restore", { snapshot: request.snapshot });
    }
    if (request.type === "dispose") {
      checkpoints?.close(new VMError("ABORTED", "Userspace execution was disposed"));
      events.close();
      return undefined;
    }
    throw new VMError("FEATURE_NOT_AVAILABLE", `Operation ${request.type} is unavailable in Userspace mode`);
  };

  const transport = {
    postMessage(value: unknown): void {
      if (closed) return;
      let incoming;
      try {
        incoming = decodeControlIncoming(value);
      } catch (error) {
        const id = decodeRequestId(value);
        if (id !== undefined) reply({ id, version: PROTOCOL_VERSION, ok: false, error: serializeUnknownError(error) });
        return;
      }
      if (incoming.type === "cancel") {
        checkpoints?.cancel(incoming.requestId);
        return;
      }
      void handle(incoming).then(
        result => { reply({ id: incoming.id, version: PROTOCOL_VERSION, ok: true, value: result }); },
        (error: unknown) => { reply({ id: incoming.id, version: PROTOCOL_VERSION, ok: false, error: serializeUnknownError(error) }); },
      );
    },
    terminate(): void {
      if (closed) return;
      closed = true;
      worker.removeEventListener("error", onWorkerFailure);
      worker.removeEventListener("messageerror", onWorkerFailure);
      checkpoints?.close(new VMError("ABORTED", "Userspace execution was disposed"));
      events.close();
      worker.terminate();
    },
    addEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void {
      target.addEventListener(type, listener);
    },
    removeEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void {
      target.removeEventListener(type, listener);
    },
  };

  return new WorkerClient<ControlOperations>(transport, controlResponseDecoders);
}
