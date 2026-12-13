import {decodeSHA256} from "../../values.js";
import {record,string} from "../decode.js";
import {decodeUserspaceRootfsManifest,verifyUserspaceRootfsManifest,MAX_ROOTFS_METADATA_BYTES,type TrustedRootfsKey} from "../userspace-rootfs.js";
import {managedImageUrl} from "../managed-image.js";
import type {PreparedImageIdentity} from "../protocol/storage.js";
import {VMError} from "../errors.js";
import type {RootfsNetworkClient} from "./rootfs-network-channel.js";
import {read,manifestExists,write,sha256,type Backend} from "./rootfs-store-backend.js";
import {readVerifiedOxrfCache} from "./rootfs-oxrf-cache.js";

/** Only metadata is fetched; failure must not prevent starting the already verified image. */
export async function requestedRootfsImage(backend:Backend,network:RootfsNetworkClient,
  request:{readonly href:string;readonly trusted:TrustedRootfsKey;readonly digest?:string},signal?:AbortSignal):Promise<{readonly id:string;readonly version:string}|undefined> {
 updateActive(signal);
 if(request.digest!==undefined) {
  const cached=await cachedRootfsImage(backend,request.href,request.trusted,request.digest);
  if(cached!==undefined)return cached;
 }
 try {
  const bounded=AbortSignal.any([AbortSignal.timeout(2_000),...(signal===undefined?[]:[signal])]);
  const url=managedImageUrl(request.href),bytes=await network.fetchManifest(url,bounded),actual=await sha256(bytes);
  if(request.digest!==undefined&&actual!==request.digest)throw new VMError("PROTOCOL_ERROR","Offered rootfs differs from its manifest pin");
  const manifest=decodeUserspaceRootfsManifest(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)) as unknown,url);
  await verifyUserspaceRootfsManifest(manifest,request.trusted);
  bounded.throwIfAborted();
  await write(backend,"manifests",`${actual}.json`,bytes);
  return {id:manifest.id,version:manifest.version};
 } catch {
  updateActive(signal);
  return undefined;
 }
}
function updateActive(signal?:AbortSignal):void {
 if(signal?.aborted===true)throw new VMError("ABORTED","Image update inspection was cancelled");
}

/** An update offer is signed cached metadata, never a URL-derived guess or a network fetch. */
export async function cachedRootfsImage(backend:Backend,href:string,trusted:TrustedRootfsKey,digest?:string):Promise<PreparedImageIdentity|undefined> {
 try {
  const url=managedImageUrl(href);
  let targetDigest = digest;
  let activeFile: string | undefined;
  if (targetDigest === undefined) {
   const markerBytes = await read(backend, "root", "active.json", 8192);
   if (markerBytes !== undefined) {
    const marker = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(markerBytes)) as unknown, "cached rootfs marker");
    if (string(marker["manifestUrl"], "cached manifest URL") === url.href) {
     const file = string(marker["file"], "cached manifest file");
     if (!file.includes("/") && !file.includes("\\") && !file.includes("\0")) {
      activeFile = file;
      const match = /^([0-9a-f]{64})\.json$/u.exec(file);
      if (match?.[1] !== undefined) targetDigest = match[1];
     }
    }
   }
  }
  if (targetDigest !== undefined) {
   const [hit, hasManifest] = await Promise.all([
    readVerifiedOxrfCache(backend, url, targetDigest, trusted),
    manifestExists(backend, targetDigest),
   ]);
   if (hit !== undefined && hasManifest && hit.receipt.schemaVersion >= 5) {
    return {
     id: hit.receipt.id, version: hit.receipt.versionId, mode: "userspace",
     manifestSHA256: decodeSHA256(targetDigest, "cached signed manifest"),
     cpuProfile: hit.receipt.cpuProfile, keyId: trusted.keyId, signatureVerified: true,
    };
   }
  }
  let bytes=digest===undefined?undefined:await read(backend,"manifests",`${digest}.json`,MAX_ROOTFS_METADATA_BYTES);
  if(bytes===undefined && activeFile !== undefined) {
   bytes=await read(backend,"manifests",activeFile,MAX_ROOTFS_METADATA_BYTES);
  }
  if(bytes===undefined) {
   const markerBytes=await read(backend,"root","active.json",8192);if(markerBytes===undefined)return undefined;
   const marker=record(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(markerBytes)) as unknown,"cached rootfs marker");
   if(string(marker["manifestUrl"],"cached manifest URL")!==url.href)return undefined;
   const file=string(marker["file"],"cached manifest file");if(file.includes("/")||file.includes("\\")||file.includes("\0"))return undefined;
   bytes=await read(backend,"manifests",file,MAX_ROOTFS_METADATA_BYTES);
  }
  if(bytes===undefined)return undefined;const actual=await sha256(bytes);if(digest!==undefined&&actual!==digest)return undefined;
  const manifest=decodeUserspaceRootfsManifest(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)) as unknown,url);
  if(manifest.schemaVersion<5)return undefined;
  await verifyUserspaceRootfsManifest(manifest,trusted);
  return {id:manifest.id,version:manifest.version,mode:"userspace",manifestSHA256:decodeSHA256(actual,"cached signed manifest"),cpuProfile:manifest.cpuProfile,keyId:trusted.keyId,signatureVerified:true};
 } catch {return undefined;}
}
