import { exactKeys, record } from "../decode.js";
import { VMError } from "../errors.js";
import { decodeSnapshotId } from "./snapshots.js";

export type SelectedNativeFiles = {
  readonly sourceId: string;
  readonly directReady?: true;
  readonly replaced?: string;
};

export function decodeSelectedNativeFiles(value: unknown): SelectedNativeFiles {
  const input = record(value, "selected native files");
  exactKeys(input, ["sourceId"], ["directReady", "replaced"]);
  const directReady = input["directReady"];
  if (directReady !== undefined && directReady !== true) {
    throw new VMError("PROTOCOL_ERROR", "direct-ready selection flag must be true");
  }
  return {
    sourceId: decodeSnapshotId(input["sourceId"]),
    ...(directReady === true ? { directReady: true } : {}),
    ...(input["replaced"] === undefined ? {} : { replaced: decodeSnapshotId(input["replaced"]) }),
  };
}
