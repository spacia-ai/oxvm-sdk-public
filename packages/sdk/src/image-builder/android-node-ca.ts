import { X509Certificate } from "node:crypto";
import { completeCaBlocks, MAX_NODE_CA_BYTES, packageCaPath, type AndroidCaLists } from "../runtime/android-node-ca.js";
import { record, exactKeys, string } from "../runtime/decode.js";
import { VMError } from "../runtime/errors.js";
import { decodeSHA256 } from "../values.js";
import type { FileArtifactInput } from "./contracts.js";
import { checkedArtifact, hash } from "./files.js";

export type AndroidCaInput = AndroidCaLists & { readonly path: string; readonly artifact: FileArtifactInput };

/** Check the author measurements independently with OpenSSL. Keep only the pins in the signed profile. */
export async function androidCaRows(input: unknown, executable: string): Promise<{ readonly path: string; readonly rows: readonly string[] }> {
  const ca = record(input, "Android Node CA input");
  exactKeys(ca, ["path", "artifact", "startupSHA256", "bundledSHA256", "extraSHA256", "defaultWithExtraSHA256", "system", "defaultPolicy"]);
  const path = string(ca["path"], "CA guest path"), artifact = record(ca["artifact"], "CA source");
  exactKeys(artifact, ["path", "sha256"]);
  if (!packageCaPath(executable, path) || ca["system"] !== "empty" || ca["defaultPolicy"] !== "bundled-and-extra") throw new VMError("INVALID_ARGUMENT", "Unqualified Android CA source or policy");
  const file = { path: string(artifact["path"], "CA file"), sha256: decodeSHA256(artifact["sha256"], "CA file digest") };
  const startup = decodeSHA256(ca["startupSHA256"], "CA runtime startup digest");
  const bytes = await checkedArtifact(file, process.cwd(), undefined, MAX_NODE_CA_BYTES);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new VMError("INVALID_ARGUMENT", "Invalid Android CA source encoding"); }
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu) ?? [];
  if (!completeCaBlocks(text, blocks.length)) throw new VMError("INVALID_ARGUMENT", "Incomplete CA source");
  let certificates: X509Certificate[];
  try { certificates = blocks.map(block => new X509Certificate(block)); }
  catch { throw new VMError("INVALID_ARGUMENT", "Invalid Android CA certificate"); }
  const bundled = certificates.map(cert => `-----BEGIN CERTIFICATE-----\n${cert.raw.toString("base64").match(/.{1,72}/gu)?.join("\n") ?? ""}\n-----END CERTIFICATE-----`);
  const extra = certificates.map(cert => cert.toString());
  for (const [field, list] of [["bundledSHA256", bundled], ["extraSHA256", extra], ["defaultWithExtraSHA256", [...bundled, ...extra]]] as const) {
    if (decodeSHA256(ca[field], field) !== hash(JSON.stringify(list))) throw new VMError("INVALID_ARGUMENT", "CA list differs from the original Node evidence", { field });
  }
  return { path, rows: [`node-ca-file\t${path}\t${file.sha256}`, ["node-ca-lists", ca["bundledSHA256"], ca["extraSHA256"], ca["defaultWithExtraSHA256"]].join("\t"), `node-ca-startup\t${startup}`, "node-ca-policy\tempty-system\tbundled-and-extra"] };
}
