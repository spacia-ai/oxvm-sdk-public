import { availableStorageBytes, readBrowserQuota, DISK_RESERVE_BYTES, refusedWrite } from "./browser-quota.js";
import type { ImagePreparationProgress } from "./rootfs-image-preparation.js";
import type { UserspaceSnapshotManifest } from "./snapshot-manifest.js";
import {cachedWorkspaceSource} from "./rootfs-workspace-source.js";
import {cachedRootfsImage,requestedRootfsImage} from "./rootfs-cached-image.js";
import {openCachedRootfsFile} from "./rootfs-file-read.js";
import { retainRootfsRead, type RootfsReadLock } from "./rootfs-read-lock.js";
import type {WorkspaceReadLease} from "./workspace-read.js";
import {decodeSHA256} from "../../values.js";
import { record, string } from "../decode.js";
import { VMError } from "../errors.js";
import { assertImageNativeUtilities } from "../native-utilities.js";
import type { ImagePreparation } from "../../values.js";
import type { ImageAcquisitionReason } from "../protocol/image-preparation.js";
import {
  decodeUserspaceRootfsManifest,
  encodeUserspaceRootfsMetadata,
  verifyUserspaceRootfsManifest,
  rootfsClosure,
  type UserspaceRootfsManifest,
  type UserspaceRootfsBlob,
  type TrustedRootfsKey,
} from "../userspace-rootfs.js";
import { decodeAotCatalog, verifyAotCatalog } from "../aot-catalog.js";
import { managedImageUrl } from "../managed-image.js";
import type { PreparedImageIdentity, PreparedSystemAot, PreparedUserspaceRootfs } from "../protocol/storage.js";
import type { RootfsNetworkClient } from "./rootfs-network-channel.js";
import type { UserspaceRootfsRead } from "./userspace-storage-channel.js";
import { buildWorkspaceDelta } from "./workspace-delta.js";
import type { WorkspaceImage } from "./workspace-rebase.js";

import { activate as activateBackend, compactRawManifest, manifestExists, read as readRootfsCache, remove, verifiedFile, verifiedBytes, write as writeRootfsCache, openDatabase, sha256, type Backend, type RootfsSpaceReserve } from "./rootfs-store-backend.js";
import { findOxrfFileIdentity, loadVerifiedPackIndex, readVerifiedOxrfCache, readVerifiedPackedBlob, writeVerifiedOxrfCache, type VerifiedOxrfCacheHit } from "./rootfs-oxrf-cache.js";
import type { RootfsPackMiss } from "./rootfs-pack-failures.js";
import { RootfsCheckpoints, type RootfsCheckpointOwner, type RootfsCheckpointSource, type RootfsCheckpointDestination, type RootfsCheckpointBaseline } from "./rootfs-checkpoints.js";
export type { RootfsCheckpointOwner, RootfsCheckpointDestination, RootfsCheckpointBaseline } from "./rootfs-checkpoints.js";

export interface PreviousRootfs {
  readonly rootTreeSha256: string;
  readonly metadata: Uint8Array;
  openFile(path: string, sha256: string, bytes: number, signal: AbortSignal): Promise<WorkspaceReadLease>;
}

export class RootfsStore {
  #imagePreparation: ImagePreparation = "on-demand";
  #localOnly = false;
  #cachedOnly = false;
  #requestedImage:{readonly id:string;readonly version:string}|undefined;
  #foreignWorkspace: { readonly source: RootfsCheckpointSource; readonly allowNetwork: boolean; readonly retire: () => void } | undefined;
  #identity:PreparedImageIdentity|undefined;
  #prepared:PreparedUserspaceRootfs|undefined;
  #preparedCheckpoint:{readonly owner:RootfsCheckpointOwner;readonly source:RootfsCheckpointSource;readonly files:ReadonlyMap<string,UserspaceRootfsBlob>}|undefined;
  readonly #backend: Backend;
  readonly #network: RootfsNetworkClient;
  #active: UserspaceRootfsManifest | undefined;
  #activeSource: RootfsCheckpointSource | undefined;
  #activeDeferred: {
    readonly hit: VerifiedOxrfCacheHit;
    readonly trusted: TrustedRootfsKey;
    readonly url: URL;
    hydrating: Promise<RootfsCheckpointSource> | undefined;
    packIndex: Promise<Uint8Array<ArrayBuffer> | undefined> | undefined;
  } | undefined;
  #pendingOxrfWrite: Promise<void> | undefined;
  #pendingCompact: Promise<void> | undefined;
  #oxrfTimer: ReturnType<typeof setTimeout> | undefined;
  #compactTimer: ReturnType<typeof setTimeout> | undefined;
  #runOxrfWrite: (() => Promise<void>) | undefined;
  #runCompact: (() => Promise<void>) | undefined;
  #activeTrust: TrustedRootfsKey | undefined;
  readonly #checkpoints: RootfsCheckpoints;
  #activeFiles = new Map<string, UserspaceRootfsBlob>();

  private constructor(backend: Backend, network: RootfsNetworkClient) {
    this.#backend = backend;
    this.#network = network;
    this.#checkpoints = new RootfsCheckpoints(backend, network);
  }

  /** Image writes refused for space release the origin's disk `reserve` once and run again. */
  static opfs(root: FileSystemDirectoryHandle, network: RootfsNetworkClient, reserve?: RootfsSpaceReserve): RootfsStore {
    return new RootfsStore({ kind: "opfs", root, ...(reserve === undefined ? {} : { reserve }) }, network);
  }

  static inspectCachedCheckpoint(root: FileSystemDirectoryHandle, owner: RootfsCheckpointOwner, trusted: TrustedRootfsKey): Promise<RootfsCheckpointSource | undefined> {
    return RootfsCheckpoints.inspectCached({ kind: "opfs", root }, owner, trusted);
  }

  static inspectCachedImagePin(root:FileSystemDirectoryHandle,owner:RootfsCheckpointOwner,trusted:TrustedRootfsKey):Promise<RootfsCheckpointSource|undefined> {
    return RootfsCheckpoints.inspectCachedImage({kind:"opfs",root},owner,trusted);
  }

  static inspectCachedImagePinFast(root: FileSystemDirectoryHandle, owner: RootfsCheckpointOwner, trusted: TrustedRootfsKey): Promise<VerifiedOxrfCacheHit | undefined> {
    return RootfsCheckpoints.inspectCachedImageFast({ kind: "opfs", root }, owner, trusted);
  }

  static inspectInstalledImage(root:FileSystemDirectoryHandle,digest:string,trusted:TrustedRootfsKey):Promise<RootfsCheckpointSource|undefined> {
    return RootfsCheckpoints.inspectCachedImage({kind:"opfs",root},installedOwner(digest),trusted,digest);
  }

  static inspectCachedImage(root:FileSystemDirectoryHandle,href:string,trusted:TrustedRootfsKey,digest?:string):Promise<PreparedImageIdentity|undefined> {
    return cachedRootfsImage({kind:"opfs",root},href,trusted,digest);
  }

  inspectCachedImage(href:string,trusted:TrustedRootfsKey,digest?:string):Promise<PreparedImageIdentity|undefined> {
    return cachedRootfsImage(this.#backend,href,trusted,digest);
  }

  async inspectRequestedImage(href:string,trusted:TrustedRootfsKey,digest?:string,signal?:AbortSignal,cachedOnly=false):Promise<void> {
    this.#requestedImage=cachedOnly ? await cachedRootfsImage(this.#backend,href,trusted,digest)
      : await requestedRootfsImage(this.#backend,this.#network,{href,trusted,...(digest===undefined?{}:{digest})},signal);
  }

  async checkForUpdate(href:string,trusted:TrustedRootfsKey,digest?:string,signal?:AbortSignal):Promise<{readonly id:string;readonly version:string}|null> {
    const before = this.#activeSource ?? this.#activeDeferred;
    const beforeId = this.#activeSource?.manifest.id ?? this.#activeDeferred?.hit.receipt.id;
    const beforeVersion = this.#activeSource?.manifest.version ?? this.#activeDeferred?.hit.receipt.versionId;
    const offer=await requestedRootfsImage(this.#backend,this.#network,{href,trusted,...(digest===undefined?{}:{digest})},signal);
    if(before===undefined||(this.#activeSource ?? this.#activeDeferred)!==before||offer===undefined||offer.id===beforeId&&offer.version===beforeVersion)return null;
    this.#requestedImage=offer;return offer;
  }

  /** The IndexedDB fallback store, in the storage scope's `database`. */
  static indexedDb(network: RootfsNetworkClient, database: string): RootfsStore {
    return new RootfsStore({ kind: "indexeddb", database: openDatabase(database) }, network);
  }

  /**
   * `manifestBytes` are the pinned manifest's bytes when another owner already fetched them (the runtime page does on a
   * cold start). They replace the download and pass exactly its checks: the pin, then the trusted key's signature.
   */
  async prepare(manifestHref: string, trusted: TrustedRootfsKey, manifestSHA256?: string,cachedOnly=false,signal?:AbortSignal,imagePreparation:ImagePreparation="on-demand",manifestBytes?:Uint8Array<ArrayBuffer>,preverifiedOxrf?:VerifiedOxrfCacheHit): Promise<PreparedUserspaceRootfs> {
    this.#imagePreparation = imagePreparation;
    this.#checkpoints.beginPreparation();
    try {
      const manifestUrl = managedImageUrl(manifestHref);
      if (manifestBytes !== undefined && (manifestSHA256 === undefined || cachedOnly)) throw new VMError("PROTOCOL_ERROR", "Handed Userspace manifest bytes need their pin and a start that may download");
      if (imagePreparation === "on-demand" && manifestBytes === undefined && manifestSHA256 !== undefined) {
        const fast = await this.#tryPrepareFromOxrfCache(manifestUrl, trusted, manifestSHA256, cachedOnly, signal, preverifiedOxrf);
        if (fast !== undefined) return fast;
      }
      const fetched = manifestBytes === undefined
        ? await this.#fetchOrCachedManifest(manifestUrl, manifestSHA256, cachedOnly, signal)
        : { bytes: manifestBytes, digest: undefined, fromCache: false };
      const bytes = fetched.bytes;
      const manifestDigest = fetched.digest ?? await sha256(bytes);
      if (manifestSHA256 !== undefined && manifestDigest !== manifestSHA256) throw new VMError("PROTOCOL_ERROR", "Userspace manifest digest differs from its pin");
      let decoded: unknown;
      try {
        decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
      } catch {
        throw new VMError("PROTOCOL_ERROR", "Userspace rootfs manifest is not valid UTF-8 JSON");
      }
      const manifest = decodeUserspaceRootfsManifest(decoded, manifestUrl);
      await verifyUserspaceRootfsManifest(manifest, trusted);
      assertImageNativeUtilities(manifest.nativeUtilities);
      const source = { manifest, bytes, url: manifestUrl, digest: manifestDigest };
      await this.#activateVerifiedSource(source, cachedOnly, imagePreparation, signal ?? new AbortController().signal, fetched.fromCache);
      this.retireWorkspaceBase();
      this.#activeDeferred = undefined;
      this.#activeSource = source;
      this.#cachedOnly = cachedOnly;
      this.#activeTrust = { ...trusted, publicKey: trusted.publicKey.slice() };
      if(!cachedOnly)this.#requestedImage={id:manifest.id,version:manifest.version};
      const aot = manifest.aot === undefined
        ? undefined
        : await this.#prepareUserspaceAot(manifest.aot, manifest.rootTreeSha256, trusted, cachedOnly, signal);
      const baseResult = this.#setActive(manifest, manifestDigest, trusted.keyId);
      const result: PreparedUserspaceRootfs = aot === undefined ? baseResult : { ...baseResult, aot };
      this.#prepared = result;
      const metadata = result.metadata instanceof Uint8Array && result.metadata.buffer instanceof ArrayBuffer
        ? new Uint8Array(result.metadata.buffer, result.metadata.byteOffset, result.metadata.byteLength)
        : new Uint8Array(result.metadata);
      this.#scheduleOxrfCacheWrite(source, trusted, metadata);
      return result;
    } finally { this.#checkpoints.endPreparation(); }
  }

  async #tryPrepareFromOxrfCache(
    manifestUrl: URL,
    trusted: TrustedRootfsKey,
    manifestSHA256: string,
    cachedOnly: boolean,
    signal: AbortSignal | undefined,
    preverifiedOxrf: VerifiedOxrfCacheHit | undefined,
  ): Promise<PreparedUserspaceRootfs | undefined> {
    const hit = preverifiedOxrf !== undefined
      && preverifiedOxrf.receipt.manifestUrl === manifestUrl.href
      && preverifiedOxrf.receipt.manifestSHA256 === manifestSHA256
      && preverifiedOxrf.receipt.keyId === trusted.keyId
      ? preverifiedOxrf
      : await readVerifiedOxrfCache(this.#backend, manifestUrl, manifestSHA256, trusted);
    if (hit === undefined) return undefined;
    signal?.throwIfAborted();
    const [hasManifest, ...evidenceOk] = await Promise.all([
      manifestExists(this.#backend, manifestSHA256),
      ...hit.receipt.evidence.map(ev => verifiedFile(this.#backend, "blobs", ev.sha256, ev.bytes, ev.sha256)),
    ]);
    signal?.throwIfAborted();
    if (!hasManifest || evidenceOk.some(ok => !ok)) return undefined;
    await activateBackend(this.#backend, manifestUrl, manifestSHA256, hit.receipt.rootTreeSha256, undefined, true);
    signal?.throwIfAborted();
    this.retireWorkspaceBase();
    this.#active = undefined;
    this.#activeSource = undefined;
    this.#activeFiles.clear();
    this.#activeDeferred = {
      hit,
      trusted: { keyId: trusted.keyId, publicKey: trusted.publicKey.slice() },
      url: manifestUrl,
      hydrating: undefined,
      packIndex: undefined,
    };
    this.#cachedOnly = cachedOnly;
    this.#activeTrust = { keyId: trusted.keyId, publicKey: trusted.publicKey.slice() };
    if (!cachedOnly) this.#requestedImage = { id: hit.receipt.id, version: hit.receipt.versionId };
    this.#requestedImage ??= { id: hit.receipt.id, version: hit.receipt.versionId };
    const requested = this.#requestedImage;
    const update = requested.id === hit.receipt.id && requested.version === hit.receipt.versionId
      ? undefined
      : requested;
    const aot = hit.receipt.aot === undefined
      ? undefined
      : await this.#prepareUserspaceAot(
        { url: managedImageUrl(hit.receipt.aot.url, manifestUrl), bytes: hit.receipt.aot.bytes, sha256: hit.receipt.aot.sha256 },
        hit.receipt.rootTreeSha256,
        trusted,
        cachedOnly,
        signal,
      );
    const result: PreparedUserspaceRootfs = {
      ...hit.prepared,
      ...(update === undefined ? {} : { update }),
      ...(aot === undefined ? {} : { aot }),
    };
    this.#identity = result.identity;
    this.#prepared = result;
    return result;
  }

  async #prepareUserspaceAot(
    ref: { readonly url: URL; readonly bytes: number; readonly sha256: string },
    rootTreeSha256: string,
    trusted: TrustedRootfsKey,
    cachedOnly: boolean,
    signal: AbortSignal | undefined,
  ): Promise<PreparedSystemAot> {
    try {
      const loadVerified = async (target: { readonly url: URL; readonly bytes: number; readonly sha256: string }): Promise<Uint8Array<ArrayBuffer>> => {
        const cached = await verifiedBytes(this.#backend, "blobs", target.sha256, target.bytes, target.sha256);
        if (cached !== undefined) return cached;
        if (cachedOnly) throw new VMError("STORAGE_NOT_FOUND", "Userspace AOT artifact is not cached");
        const fetched = await this.#network.fetchBlob(target.url, target.bytes, target.sha256, signal);
        await writeRootfsCache(this.#backend, "blobs", target.sha256, fetched, () => false).catch(() => undefined);
        return fetched;
      };
      const catalogBytes = await loadVerified(ref);
      const catalogValue: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(catalogBytes));
      const catalog = decodeAotCatalog(catalogValue, ref.url);
      if (catalog.schemaVersion !== 3 || catalog.machineSha256 !== rootTreeSha256) {
        throw new VMError("PROTOCOL_ERROR", "Userspace AOT catalog identity does not match");
      }
      await verifyAotCatalog(catalog, trusted);
      const index = await loadVerified(catalog.index);
      return {
        kind: "ready",
        catalogUrl: ref.url.href,
        catalogSha256: ref.sha256,
        machineSha256: rootTreeSha256,
        keyId: catalog.signing.keyId,
        signatureVerified: true,
        coreRuntimeKey: catalog.compatibility.coreRuntimeKey,
        indexSha256: catalog.index.sha256,
        index,
        packs: catalog.packs.map((pack) => ({
          url: pack.url.href,
          bytes: pack.bytes,
          sha256: pack.sha256,
          phase: pack.phase,
          sourceSha256: pack.sourceSha256,
          memberCount: pack.memberCount,
          score: pack.score,
        })),
      };
    } catch {
      signal?.throwIfAborted();
      return { kind: "skipped", reason: cachedOnly ? "offline" : "invalid-catalog" };
    }
  }

  #scheduleOxrfCacheWrite(source: RootfsCheckpointSource, trusted: TrustedRootfsKey, metadata: Uint8Array<ArrayBuffer>): void {
    this.#clearPostPrepareTimers();
    const trustedCopy: TrustedRootfsKey = { keyId: trusted.keyId, publicKey: trusted.publicKey.slice() };
    const runOxrf = (): Promise<void> => {
      this.#runOxrfWrite = undefined;
      const task = writeVerifiedOxrfCache(this.#backend, {
        manifestUrl: source.url,
        manifestSHA256: source.digest,
        manifestBytes: source.bytes.byteLength,
        trusted: trustedCopy,
        manifest: source.manifest,
        metadata,
      }).catch(() => undefined);
      this.#pendingOxrfWrite = task;
      return task;
    };
    const runCompact = (): Promise<void> => {
      this.#runCompact = undefined;
      const task = compactRawManifest(this.#backend, `${source.digest}.json`, source.bytes).catch(() => undefined);
      this.#pendingCompact = task;
      return task;
    };
    this.#runOxrfWrite = runOxrf;
    this.#runCompact = runCompact;
    // Write the small warm-boot OXRF cache shortly after cold boot settles (~60 ms),
    // while deferring heavier gzip manifest compaction (~250 ms) until idle.
    this.#oxrfTimer = setTimeout(() => {
      this.#oxrfTimer = undefined;
      void runOxrf();
    }, 60);
    this.#compactTimer = setTimeout(() => {
      this.#compactTimer = undefined;
      void runCompact();
    }, 250);
  }

  #clearPostPrepareTimers(): void {
    if (this.#oxrfTimer !== undefined) {
      clearTimeout(this.#oxrfTimer);
      this.#oxrfTimer = undefined;
    }
    if (this.#compactTimer !== undefined) {
      clearTimeout(this.#compactTimer);
      this.#compactTimer = undefined;
    }
  }

  async flushBackground(): Promise<void> {
    this.#clearPostPrepareTimers();
    await (this.#runOxrfWrite !== undefined ? this.#runOxrfWrite() : this.#pendingOxrfWrite);
    await (this.#runCompact !== undefined ? this.#runCompact() : this.#pendingCompact);
  }

  async #hydrateActive(signal?: AbortSignal): Promise<RootfsCheckpointSource> {
    if (this.#activeSource !== undefined) return this.#activeSource;
    const deferred = this.#activeDeferred;
    if (deferred === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "no Userspace rootfs is active");
    if (deferred.hydrating === undefined) {
      deferred.hydrating = (async () => {
        const bytes = await readRootfsCache(this.#backend, "manifests", `${deferred.hit.receipt.manifestSHA256}.json`, 128 * 1024 ** 2);
        if (bytes === undefined || bytes.byteLength !== deferred.hit.receipt.manifestBytes || await sha256(bytes) !== deferred.hit.receipt.manifestSHA256) {
          throw new VMError("STORAGE_ERROR", "Cached rootfs manifest is missing or corrupted", { reason: "image-not-cached" });
        }
        const manifest = decodeUserspaceRootfsManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown, deferred.url);
        await verifyUserspaceRootfsManifest(manifest, deferred.trusted);
        assertImageNativeUtilities(manifest.nativeUtilities);
        const source: RootfsCheckpointSource = { manifest, bytes, url: deferred.url, digest: deferred.hit.receipt.manifestSHA256 };
        if (this.#activeDeferred === deferred) {
          this.#activeDeferred = undefined;
          this.#activeSource = source;
          this.#active = manifest;
          this.#activeFiles = filesOf(manifest);
        }
        return source;
      })();
      void deferred.hydrating.catch(() => { deferred.hydrating = undefined; });
    }
    const source = await deferred.hydrating;
    signal?.throwIfAborted();
    return source;
  }

  async #activateVerifiedSource(source: RootfsCheckpointSource, cachedOnly: boolean, preparation: ImagePreparation, signal: AbortSignal, alreadyStored = false): Promise<void> {
    const { manifest, digest } = source, packs = this.#checkpoints.packs, provenance = manifest.provenance;
    const evidence = [provenance.sbom, provenance.notices, provenance.correspondingSources, provenance.reproducibility] as const;
    // A before-ready install will use this signed pack anyway. Fetch it once when it carries all four evidence files.
    const mayAcquirePack = !cachedOnly && preparation === "before-ready" && sharedEvidencePack(manifest, evidence);
    let acquiring: Promise<boolean> | undefined, retaining: RootfsReadLock | undefined;
    const acquirePack = async (): Promise<boolean> => {
      try {
        retaining = await retainRootfsRead(signal);
        return await packs.acquireBlob(manifest, digest, evidence[0], signal, preparation, retaining);
      } catch { signal.throwIfAborted(); return false; }
    };
    const packed = async (blob: UserspaceRootfsBlob): Promise<boolean> => {
      try {
        const file = await packs.openFile(manifest, digest, blob, signal, () => {}, retaining !== undefined);
        if (file === undefined) return false;
        await file.retire();
        return true;
      } catch { signal.throwIfAborted(); return false; }
    };
    const loose = (blob: UserspaceRootfsBlob) => verifiedFile(this.#backend, "blobs", blob.sha256, blob.bytes, blob.sha256);
    try {
      // Activation requires every evidence file, and reports the first failed file in manifest order.
      const retained = await Promise.allSettled(evidence.map(async blob => {
        if (await packed(blob) || await loose(blob)) return;
        if (mayAcquirePack && await (acquiring ??= acquirePack()) && await packed(blob)) return;
        if (cachedOnly && preparation !== "before-ready") throw new VMError("STORAGE_ERROR", "retained rootfs evidence is not cached", { reason: "image-not-cached" });
        await this.#checkpoints.ensureBlob(blob, signal);
      }));
      const failed = retained.find(outcome => outcome.status === "rejected");
      if (failed !== undefined) { const failure: unknown = failed.reason; throw failure; }
      signal.throwIfAborted();
      await this.#checkpoints.activate(source, signal, retaining, alreadyStored, true);
    } finally { await retaining?.(); }
  }

  #setActive(manifest: UserspaceRootfsManifest,digest:string,keyId:string): PreparedUserspaceRootfs {
    this.#active = manifest;
    this.#activeFiles=filesOf(manifest);
    this.#requestedImage??={id:manifest.id,version:manifest.version};
    const result=this.#describe(manifest,digest,keyId);
    this.#identity=result.identity;this.#prepared=result;return result;
  }

  #describe(manifest:UserspaceRootfsManifest,digest:string,keyId:string):PreparedUserspaceRootfs {
    const requested=this.#requestedImage;
    const update=requested===undefined||requested.id===manifest.id&&requested.version===manifest.version?undefined:requested;
    return {...prepared(manifest,digest,keyId),...(update===undefined?{}:{update})};
  }

  currentRootfs():PreparedUserspaceRootfs {
    if(this.#prepared===undefined)throw new VMError("FEATURE_NOT_AVAILABLE","No verified rootfs is active");
    return this.#prepared;
  }

  currentIdentity():PreparedImageIdentity {
    if(this.#identity===undefined) throw new VMError("FEATURE_NOT_AVAILABLE","no verified Userspace image is active");
    return {...this.#identity};
  }

  /** Reopen exactly the previous signed image without selecting it for execution. */
  async previousRootfs(owner: RootfsCheckpointOwner): Promise<PreviousRootfs> {
    const trusted = this.#activeTrust;
    if (trusted === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "No image trust is active");
    const source = await RootfsCheckpoints.inspectCachedImage(this.#backend, owner, trusted);
    if (source === undefined) throw new VMError("STORAGE_ERROR", "The prior managed root could not be verified", { reason: "prior-root-unavailable" });
    const files = filesOf(source.manifest);
    return { rootTreeSha256: source.manifest.rootTreeSha256, metadata: encodeUserspaceRootfsMetadata(source.manifest),
      openFile: async (path, sha256, bytes, signal) => {
        const blob = files.get(path.slice(1));
        if (blob === undefined || blob.sha256 !== sha256 || blob.bytes !== bytes) {
          throw new VMError("PROTOCOL_ERROR", "System file differs from the signed prior image");
        }
        return this.#openVerifiedFile(source, blob, signal, !this.#localOnly);
      },
    };
  }

  async openCachedFile(path:string,sha256:string,bytes:number,signal:AbortSignal,snapshotId?:string):Promise<WorkspaceReadLease> {
    if (snapshotId === undefined && this.#activeSource === undefined && this.#activeDeferred !== undefined) {
      await this.#hydrateActive(signal);
    }
    const selected=snapshotId===undefined?undefined:this.#preparedCheckpoint;
    if(snapshotId!==undefined&&selected?.owner.snapshotId!==snapshotId)throw new VMError("PROTOCOL_ERROR","Rootfs read has no verified selected checkpoint source");
    const source=snapshotId===undefined?this.#activeSource:selected?.source;
    const files=source===this.#activeSource?this.#activeFiles:selected?.files;
    const blob=files?.get(path.startsWith("/")?path.slice(1):path);
    if(source===undefined||blob===undefined||blob.sha256!==sha256||blob.bytes!==bytes)throw new VMError("PROTOCOL_ERROR","Rootfs read differs from the verified active image");
    return this.#openVerifiedFile(source, blob, signal, false);
  }

  async #openVerifiedFile(source: RootfsCheckpointSource, blob: UserspaceRootfsBlob, signal: AbortSignal, allowNetwork: boolean): Promise<WorkspaceReadLease> {
    const release = await this.#checkpoints.retainRead(source, signal);
    const openPacked = async () => {
      try { return await this.#checkpoints.packs.openFile(source.manifest, source.digest, blob, signal, release, true); }
      catch { signal.throwIfAborted(); return undefined; }
    };
    try {
      const cached = await openPacked();
      if (cached !== undefined) return cached;
      if (allowNetwork && !await verifiedFile(this.#backend, "blobs", blob.sha256, blob.bytes, blob.sha256)) {
        await this.#checkpoints.ensureBlob(blob, signal, source);
        const acquired = await openPacked();
        if (acquired !== undefined) return acquired;
      }
      return await openCachedRootfsFile(this.#backend, blob, signal, release);
    } catch (error) { release(); throw error; }
  }

  async read(path: string, signal?: AbortSignal): Promise<UserspaceRootfsRead> {
    if (this.#active === undefined && this.#activeDeferred !== undefined) {
      const deferred = this.#activeDeferred;
      const found = findOxrfFileIdentity(deferred.hit.metadata, path);
      if (found === undefined) throw new VMError("STORAGE_NOT_FOUND", `rootfs file does not exist: ${path}`);
      if (deferred.hit.receipt.packsSha256 !== undefined) {
        deferred.packIndex ??= loadVerifiedPackIndex(this.#backend, deferred.hit.receipt);
        const packIndex = await deferred.packIndex;
        if (packIndex !== undefined) {
          const packed = await readVerifiedPackedBlob(this.#backend, packIndex, found.sha256, found.bytes);
          if (packed !== undefined) return { sha256: found.sha256, bytes: packed };
        }
      }
      const loose = await verifiedBytes(this.#backend, "blobs", found.sha256, found.bytes, found.sha256);
      if (loose !== undefined) return { sha256: found.sha256, bytes: loose };
      await this.#hydrateActive(signal);
    }
    const manifest = this.#active;
    if (manifest === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "no Userspace rootfs is active");
    const normalized = path.startsWith("/") ? path.slice(1) : path;
    const blob = this.#activeFiles.get(normalized);
    if (blob === undefined) throw new VMError("STORAGE_NOT_FOUND", `rootfs file does not exist: ${path}`);
    const bytes = await this.#readBlob(blob, signal);
    return { sha256: blob.sha256, bytes };
  }

  /** A file of the active image by its content hash, for prepared starts that leave image files out. */
  async readImageFile(sha256: string, bytes: number): Promise<Uint8Array<ArrayBuffer>> {
    if (this.#active === undefined && this.#activeDeferred !== undefined) await this.#hydrateActive();
    const blob = this.#active?.blobs.find(candidate => candidate.sha256 === sha256 && candidate.bytes === bytes);
    if (blob === undefined) throw new VMError("STORAGE_NOT_FOUND", "the active image holds no such file");
    return this.#readBlob(blob);
  }

  async buildWorkspaceDelta(snapshot: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    if (this.#active === undefined && this.#activeDeferred !== undefined) await this.#hydrateActive();
    const manifest = this.#active;
    if (manifest?.workspaceBaseSha256 === undefined) {
      throw new VMError("STORAGE_ERROR", "active rootfs has no shared workspace identity", {
        reason: "workspace-base-missing",
      });
    }
    return buildWorkspaceDelta(snapshot, manifest.entries, manifest.blobs);
  }

  /**
   * The /workspace tree of the image whose workspace base is `workspaceBaseSha256`: the active one,
   * or one this browser cached earlier. The cached manifest is checked against that identity, which
   * hashes the whole workspace tree; undefined when no cached image matches.
   */
  async workspaceImage(workspaceBaseSha256: string): Promise<WorkspaceImage | undefined> {
    if (this.#activeSource === undefined && this.#activeDeferred?.hit.receipt.workspaceBaseSha256 === workspaceBaseSha256) {
      await this.#hydrateActive();
    }
    const source=await cachedWorkspaceSource(this.#backend,workspaceBaseSha256,this.#activeSource);
    return source===undefined?undefined:{entries:source.manifest.entries,blobs:source.manifest.blobs};
  }

  async workspaceBaseMetadata(base: string, updateFrom?: RootfsCheckpointOwner, signal?: AbortSignal): Promise<{ readonly metadata: Uint8Array } | undefined> {
    if (this.#preparedCheckpoint === undefined && this.#activeSource === undefined && this.#activeDeferred !== undefined) {
      await this.#hydrateActive(signal);
    }
    if (this.#preparedCheckpoint === undefined && this.#activeSource === undefined) {
      throw new VMError("PROTOCOL_ERROR", "Workspace base inspection requires a verified image");
    }
    this.retireWorkspaceBase();
    const trusted = this.#activeTrust;
    // Cached tree hashes prove the contents. Only the signed prior pin also authorizes its delivery URLs.
    const prior = updateFrom !== undefined && trusted !== undefined && !this.#localOnly && !this.#cachedOnly && this.#preparedCheckpoint === undefined
      ? await RootfsCheckpoints.inspectCachedImage(this.#backend, updateFrom, trusted) : undefined;
    const updateSource = prior?.manifest.workspaceBaseSha256 === base ? prior : undefined;
    const source = updateSource ?? await cachedWorkspaceSource(this.#backend, base, this.#activeSource);
    signal?.throwIfAborted();
    if (source === undefined) return undefined;
    this.#foreignWorkspace = { source, allowNetwork: updateSource !== undefined, retire: await this.#checkpoints.retainRead(source, signal) };
    return { metadata: encodeUserspaceRootfsMetadata(source.manifest) };
  }

  retireWorkspaceBase():void {this.#foreignWorkspace?.retire();this.#foreignWorkspace=undefined;}

  async openWorkspaceBaseFile(base: string, path: string, sha256: string, bytes: number, signal: AbortSignal): Promise<WorkspaceReadLease> {
    const foreign = this.#foreignWorkspace;
    const normalized = path.startsWith("/") ? path.slice(1) : path;
    if (foreign?.source.manifest.workspaceBaseSha256 !== base || !normalized.startsWith("workspace/")) {
      throw new VMError("PROTOCOL_ERROR", "Workspace file has no admitted foreign base");
    }
    const blob = filesOf(foreign.source.manifest).get(normalized);
    if (blob === undefined || blob.sha256 !== sha256 || blob.bytes !== bytes) {
      throw new VMError("PROTOCOL_ERROR", "Workspace file differs from its proven base");
    }
    return this.#openVerifiedFile(foreign.source, blob, signal, foreign.allowNetwork);
  }

  /** A file of any image this browser cached, verified by its digest; undefined when absent. */
  cachedBlob(sha256: string, bytes: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
    if (!/^[0-9a-f]{64}$/u.test(sha256)) return Promise.resolve(undefined);
    return verifiedBytes(this.#backend, "blobs", sha256, bytes, sha256);
  }

  async pinImage(owner:RootfsCheckpointOwner) {
    if (this.#activeSource === undefined && this.#activeDeferred !== undefined) await this.#hydrateActive();
    if(this.#activeSource===undefined)throw new VMError("FEATURE_NOT_AVAILABLE","No verified rootfs is active");
    return this.#localOnly ? this.#checkpoints.pinInstalledImage(owner,this.#activeSource,installedOwner(this.#activeSource.digest))
      : this.#checkpoints.pinImage(owner,this.#activeSource);
  }

  isImagePinned(owner: RootfsCheckpointOwner, rootTreeSha256: string): Promise<boolean> {
    const source = this.#activeSource;
    if (source !== undefined) {
      if (source.manifest.rootTreeSha256 !== rootTreeSha256) return Promise.resolve(false);
      return this.#checkpoints.isImagePinned(owner, { digest: source.digest, manifestBytes: source.bytes.byteLength, url: source.url });
    }
    const deferred = this.#activeDeferred;
    if (deferred === undefined || deferred.hit.receipt.rootTreeSha256 !== rootTreeSha256) {
      return Promise.resolve(false);
    }
    return this.#checkpoints.isImagePinned(owner, {
      digest: deferred.hit.receipt.manifestSHA256,
      manifestBytes: deferred.hit.receipt.manifestBytes,
      url: deferred.url,
    });
  }

  async captureCheckpoint(owner: RootfsCheckpointOwner, progress?: (completedObjects: number) => void, baseline?: RootfsCheckpointBaseline,signal?:AbortSignal,imageProgress?:(progress:ImagePreparationProgress)=>void) {
    if (this.#activeSource === undefined && this.#activeDeferred !== undefined) await this.#hydrateActive(signal);
    if (this.#activeSource === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "no Userspace rootfs is active");
    const source = this.#activeSource;
    return this.#checkpoints.capture(owner, source, progress, baseline,signal,imageProgress === undefined ? undefined
      : value => imageProgress({ ...value, reason: "first-install", imageSHA256: source.digest }));
  }

  beginCheckpointVerification(signal?: AbortSignal): Promise<() => void> {
    return this.#checkpoints.beginVerification(signal);
  }

  async acquireCheckpoint(owner: RootfsCheckpointOwner, rootfs: UserspaceSnapshotManifest["rootfs"], bytes: Uint8Array<ArrayBuffer>, destination: RootfsCheckpointDestination, purpose: "import" | "restore" = "import"): Promise<void> {
    await this.#checkpoints.acquire(owner,rootfs,bytes,destination,purpose==="import" || !this.#localOnly);
  }

  async prepareCheckpoint(owner: RootfsCheckpointOwner, rootfs: UserspaceSnapshotManifest["rootfs"], bytes: Uint8Array<ArrayBuffer>, destination: RootfsCheckpointDestination): Promise<PreparedUserspaceRootfs> {
    const source=await this.#checkpoints.acquire(owner, rootfs, bytes, destination);
    assertImageNativeUtilities(source.manifest.nativeUtilities);
    this.#foreignWorkspace?.retire();this.#foreignWorkspace=undefined;
    this.#preparedCheckpoint={owner:{...owner},source,files:source.manifest.rootTreeSha256===this.#active?.rootTreeSha256?this.#activeFiles:filesOf(source.manifest)};
    return this.#describe(source.manifest,source.digest,destination.trusted.keyId);
  }

  async activateCheckpoint(owner: RootfsCheckpointOwner, trusted: TrustedRootfsKey): Promise<PreparedUserspaceRootfs> {
    const source = await this.#checkpoints.restore(owner, trusted);
    assertImageNativeUtilities(source.manifest.nativeUtilities);
    if(this.#activeSource?.digest===source.digest && this.#activeSource.url.href===source.url.href && this.#prepared!==undefined){
      this.#foreignWorkspace?.retire();this.#foreignWorkspace=undefined;
      return this.#prepared;
    }
    await this.#checkpoints.activate(source);
    this.#activeDeferred = undefined;
    this.#activeSource = source;
    this.#activeTrust = { ...trusted, publicKey: trusted.publicKey.slice() };
    this.#foreignWorkspace?.retire();this.#foreignWorkspace=undefined;
    return this.#setActive(source.manifest,source.digest,trusted.keyId);
  }

  inspectCheckpoint(owner: RootfsCheckpointOwner, trusted: TrustedRootfsKey): Promise<RootfsCheckpointSource | undefined> {
    return this.#checkpoints.inspect(owner, trusted);
  }

  releaseCheckpoint(owner: RootfsCheckpointOwner): Promise<void> {
    if(this.#preparedCheckpoint?.owner.workspaceId===owner.workspaceId&&this.#preparedCheckpoint.owner.snapshotId===owner.snapshotId){this.#preparedCheckpoint=undefined;this.#foreignWorkspace?.retire();this.#foreignWorkspace=undefined;}
    return this.#checkpoints.release(owner);
  }
  cachedCheckpointIdentities(availableRoot?: string): Promise<ReadonlySet<string>> { return this.#checkpoints.identities(availableRoot); }
  currentCheckpointSource():UserspaceSnapshotManifest["rootfs"] {
    const source=this.#activeSource;
    if (source !== undefined) {
      return {origin:"managed",image:{id:source.manifest.id,version:source.manifest.version},rootTreeSha256:source.manifest.rootTreeSha256,manifest:{sha256:source.digest,bytes:source.bytes.length}};
    }
    const deferred = this.#activeDeferred;
    if (deferred !== undefined) {
      const r = deferred.hit.receipt;
      return { origin: "managed", image: { id: r.id, version: r.versionId }, rootTreeSha256: r.rootTreeSha256, manifest: { sha256: r.manifestSHA256, bytes: r.manifestBytes } };
    }
    throw new VMError("FEATURE_NOT_AVAILABLE","No image is active");
  }
  async prepareImage(owner:RootfsCheckpointOwner,signal:AbortSignal,progress:(progress:ImagePreparationProgress)=>void,reason:ImageAcquisitionReason="automatic"):Promise<void> {
    if (this.#activeSource === undefined && this.#activeDeferred !== undefined) await this.#hydrateActive(signal);
    const source=this.#activeSource;if(source===undefined)throw new VMError("FEATURE_NOT_AVAILABLE","No image is active");
    const installed = installedOwner(source.digest), target = reason === "first-install" ? installed : owner;
    let downloadedBytes = 0, requestCount = 0;
    await this.#checkpoints.prepareImage(target,source,signal,
      value => { downloadedBytes = value.downloadedBytes ?? downloadedBytes; requestCount = value.requestCount ?? requestCount;
        progress({ ...value, reason, imageSHA256: source.digest }); },reason==="repair"||reason==="import",reason!=="automatic"||!this.#localOnly);
    const total = rootfsClosure(source.manifest).reduce((sum, blob) => sum + blob.bytes, 0);
    progress({ completedObjects: rootfsClosure(source.manifest).length, completedBytes: total, totalBytes: total,
      stage: "commit", imageSHA256: source.digest, reason, downloadedBytes, requestCount });
    if (source !== this.#activeSource) throw new VMError("ABORTED", "Prepared image was replaced");
    if (this.#imagePreparation === "before-ready") { this.#localOnly = true; this.#checkpoints.requireLocalImage(); }
  }
  async compactImage(signal:AbortSignal):Promise<void> {
    if (this.#activeSource === undefined && this.#activeDeferred !== undefined) await this.#hydrateActive(signal);
    const source=this.#activeSource;if(source===undefined||source.manifest.packs!==undefined)return;
    if (await this.#checkpoints.packs.index(source.manifest, source.digest) !== undefined && await this.#checkpoints.packs.available(source.manifest, source.digest)) return;
    const quota=await readBrowserQuota(typeof navigator==="object"?navigator.storage:undefined);
    const needed=rootfsClosure(source.manifest).reduce((sum,blob)=>sum+blob.bytes,0)+DISK_RESERVE_BYTES;
    if(quota.estimate===null||quota.estimate.quota-quota.estimate.usage<needed)return;
    const locks=typeof navigator==="object"?navigator.locks:undefined;if(locks===undefined)return;
    this.#checkpoints.beginPreparation();
    try {await locks.request("oxidevm-rootfs-pack-lifecycle",{mode:"shared",signal},()=>
      locks.request(`oxidevm-rootfs-packs:${source.digest}`,{signal},()=>this.#checkpoints.packs.compact(source.manifest,source.digest,signal)));}
    catch(error){if(signal.aborted)throw new VMError("ABORTED","Image compaction cancelled");if(error instanceof VMError&&error.code==="ABORTED")throw error;}
    finally{this.#checkpoints.endPreparation();}
  }
  reclaimAccelerators():Promise<void>{return this.#collectPacks(()=>this.#checkpoints.packs.reclaim());}
  async collect(): Promise<void> {
    if (this.#activeSource === undefined && this.#activeDeferred !== undefined) {
      await this.#hydrateActive().catch(() => undefined);
    }
    return this.#collectPacks(()=>this.#checkpoints.collect(this.#activeSource));
  }
  async #collectPacks(work:()=>Promise<void>):Promise<void> {
    await this.#checkpoints.settleReads();
    await this.#checkpoints.packs.settleReads();
    const locks=typeof navigator==="object"?navigator.locks:undefined;
    if(locks===undefined){await work();return;}
    // Rootfs caches span workspaces; unpublished derived chunks must survive another worker's GC.
    await locks.request("oxidevm-rootfs-pack-lifecycle",{mode:"exclusive",ifAvailable:true},async lock=>{if(lock!==null)await work();});
  }

  close(): void {
    this.#network.close();
    this.#foreignWorkspace?.retire();this.#foreignWorkspace=undefined;
    this.#active = undefined;this.#identity=undefined;this.#prepared=undefined;this.#preparedCheckpoint=undefined;this.#requestedImage=undefined;
    this.#activeSource = undefined;
    this.#activeDeferred = undefined;
    this.#clearPostPrepareTimers();
    this.#runOxrfWrite = undefined;
    this.#runCompact = undefined;
    this.#pendingOxrfWrite = undefined;
    this.#pendingCompact = undefined;
    this.#activeTrust = undefined;
    this.#activeFiles.clear();
    if (this.#backend.kind === "indexeddb") void this.#backend.database.then((database) => database.close());
  }

  async #fetchOrCachedManifest(url: URL,digest?:string,cachedOnly=false,signal?:AbortSignal): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly digest?: string; readonly fromCache: boolean }> {
    if (!cachedOnly && digest !== undefined) {
      const pinned = await readRootfsCache(this.#backend, "manifests", `${digest}.json`, 128 * 1024 ** 2);
      if (pinned !== undefined && pinned.length <= 128 * 1024 ** 2 && await sha256(pinned) === digest) return { bytes: pinned, digest, fromCache: true };
      const cached = await this.#cachedManifest(url);
      if (cached !== undefined && cached.length <= 128 * 1024 ** 2 && await sha256(cached) === digest) return { bytes: cached, digest, fromCache: true };
    }
    if(cachedOnly) {
      if(digest===undefined) throw new VMError("PROTOCOL_ERROR","cached public rootfs startup requires an exact manifest pin");
      const pinned=await readRootfsCache(this.#backend,"manifests",`${digest}.json`,128*1024**2);
      if(pinned!==undefined) return { bytes: pinned, fromCache: true };
      const cached=await this.#cachedManifest(url);
      if(cached!==undefined) return { bytes: cached, fromCache: true };
      throw new VMError("STORAGE_NOT_FOUND","retained rootfs manifest is not cached");
    }
    try { return { bytes: await this.#network.fetchManifest(url,signal), fromCache: false }; } catch(error) {
      signal?.throwIfAborted();
      const cached=await this.#cachedManifest(url);if(cached!==undefined) return { bytes: cached, fromCache: true };throw error;
    }
  }
  async #cachedManifest(url:URL):Promise<Uint8Array<ArrayBuffer>|undefined> {
    const active=await readRootfsCache(this.#backend,"root","active.json",65536);if(active===undefined) return undefined;
    try {
      const marker=record(JSON.parse(new TextDecoder().decode(active)) as unknown,"cached rootfs marker");
      if(string(marker["manifestUrl"],"cached rootfs URL")!==url.href) return undefined;
      return await readRootfsCache(this.#backend,"manifests",string(marker["file"],"cached rootfs filename"),128*1024**2);
    } catch {return undefined;}
  }

  async #readBlob(
    blob: UserspaceRootfsManifest["blobs"][number],
    signal?: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer>> {
    if (signal?.aborted === true) throw new VMError("ABORTED", "Rootfs file read cancelled");
    const source=this.#activeSource;
    let miss: RootfsPackMiss | undefined;
    const missed = (value: RootfsPackMiss) => { miss = value; };
    const options = { missed, ...(signal === undefined ? {} : { signal }) };
    if(source!==undefined){const packed=await this.#checkpoints.packs.readBlob(source.manifest,source.digest,blob,options);if(packed!==undefined)return packed;}
    const cached = await verifiedBytes(this.#backend, "blobs", blob.sha256, blob.bytes, blob.sha256);
    if (cached !== undefined) return cached;
    if (this.#localOnly) throw new VMError("STORAGE_ERROR", "Installed image data is missing; repair the image cache", { reason: "image-not-cached", ...(miss === undefined ? {} : { pack: miss.reason, chunk: miss.chunk }) });
    const transient = async () => {
      const packed = source === undefined ? undefined : await this.#checkpoints.packs.readBlob(source.manifest, source.digest, blob, { ...options, transient: true });
      return packed ?? await this.#checkpoints.fetchVerifiedBlob(blob, signal);
    };
    if (this.#imagePreparation === "on-demand" && source !== undefined) {
      if ((await availableStorageBytes() ?? Infinity) < DISK_RESERVE_BYTES + blob.bytes) return transient();
    }
    try {
      await this.#checkpoints.ensureBlob(blob, signal, source, this.#imagePreparation);
    } catch (error) {
      const reason = error instanceof VMError ? error.detail?.["reason"] : undefined;
      if (this.#imagePreparation === "on-demand" && (refusedWrite(error)
        || reason === "image-pack-write-refused" || reason === "image-pack-write-failed")) return transient();
      throw error;
    }
    if (source !== undefined) {
      const packed = await this.#checkpoints.packs.readBlob(source.manifest, source.digest, blob, options);
      if (packed !== undefined) return packed;
    }
    const content=await verifiedBytes(this.#backend,"blobs",blob.sha256,blob.bytes,blob.sha256);
    if (content===undefined) {
      await remove(this.#backend, "blobs", blob.sha256);
      throw new VMError("STORAGE_ERROR", "persisted rootfs blob failed verification", { reason: "image-not-cached", ...(miss === undefined ? {} : { pack: miss.reason, chunk: miss.chunk }) });
    }
    return content;
  }
}

function sharedEvidencePack(manifest: UserspaceRootfsManifest, evidence: readonly UserspaceRootfsBlob[]): boolean {
  const files = manifest.packs?.index.blobs;
  if (files === undefined) return false;
  const extents = evidence.map(blob => files.find(file => file.sha256 === blob.sha256)?.extents);
  const chunk = extents[0]?.[0]?.chunk;
  return chunk !== undefined && extents.every(file => file?.length === 1 && file[0]?.chunk === chunk);
}

function installedOwner(digest: string): RootfsCheckpointOwner {
  return { workspaceId: `image:${digest}`, snapshotId: "00000000-0000-4000-8000-000000000001" };
}

function prepared(manifest: UserspaceRootfsManifest,digest:string,keyId:string): PreparedUserspaceRootfs {
  return {
    ...(manifest.schemaVersion<5?{}:{identity:{id:manifest.id,version:manifest.version,mode:"userspace" as const,manifestSHA256:decodeSHA256(digest,"retained manifest digest"),cpuProfile:manifest.cpuProfile,keyId,signatureVerified:true as const}}),
    ...(manifest.snapshots===undefined?{}:{snapshots:manifest.snapshots.map(listing=>({...listing,manifest:{...listing.manifest,url:listing.manifest.url.href}}))}),
    id: manifest.id,
    version: manifest.version,
    cpuProfile: manifest.cpuProfile,
    rootTreeSha256: manifest.rootTreeSha256,
    ...(manifest.workspaceBaseSha256 === undefined ? {} : { workspaceBaseSha256: manifest.workspaceBaseSha256 }),
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    metadata: encodeUserspaceRootfsMetadata(manifest),
    runtimes: manifest.runtimes,
    ...(manifest.nativeUtilities === undefined ? {} : { nativeUtilities: manifest.nativeUtilities }),
  };
}

function filesOf(manifest:UserspaceRootfsManifest):Map<string,UserspaceRootfsBlob> {
 const blobs=new Map(manifest.blobs.map(blob=>[blob.sha256,blob])),files=new Map<string,UserspaceRootfsBlob>();
 for(const entry of manifest.entries) {const blob=entry.type==="file"?blobs.get(entry.blob):entry.type==="hardlink"?files.get(entry.target):undefined;if(blob!==undefined)files.set(entry.path,blob);}
 return files;
}
