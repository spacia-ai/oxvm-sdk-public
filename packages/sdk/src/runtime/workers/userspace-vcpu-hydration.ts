/** Watermark: proactively hydrate started secondary workers after this many new linked batches. */
export const HYDRATION_BATCH_WATERMARK = 4;
/** Watermark: proactively hydrate started secondary workers after this many new linked members. */
export const HYDRATION_MEMBER_WATERMARK = 128;

export interface PlannedHydrationDelta {
  readonly vcpu: number;
  readonly fromIndex: number;
  readonly nextIndex: number;
}

/**
 * Pure per-worker hydration watermark scheduler for ADR 0032 secondary Userspace vCPUs (Pillar 2B).
 *
 * Tracks each started secondary worker's highest delivered shared-module log index so the primary
 * vCPU can proactively push linked batches while secondary workers sit idle (using the existing
 * v4 `shared-module-delta` wire command with zero protocol bump), while deduplicating seamlessly
 * against pull-on-demand `sync-modules` requests.
 */
export class UserspaceVcpuHydration {
  readonly #hydratedIndex = new Map<number, number>();
  readonly #batchWatermark: number;
  readonly #memberWatermark: number;
  #pendingLinkedBatches = 0;
  #pendingLinkedMembers = 0;
  #totalLinkedBatches = 0;

  constructor(
    batchWatermark = HYDRATION_BATCH_WATERMARK,
    memberWatermark = HYDRATION_MEMBER_WATERMARK,
  ) {
    this.#batchWatermark = Math.max(1, Math.floor(batchWatermark));
    this.#memberWatermark = Math.max(1, Math.floor(memberWatermark));
  }

  get hasLinkedBatches(): boolean {
    return this.#totalLinkedBatches > 0;
  }

  registerWorker(vcpu: number): void {
    if (!this.#hydratedIndex.has(vcpu)) {
      this.#hydratedIndex.set(vcpu, 0);
    }
  }

  removeWorker(vcpu: number): void {
    this.#hydratedIndex.delete(vcpu);
  }

  hydratedIndex(vcpu: number): number {
    return this.#hydratedIndex.get(vcpu) ?? 0;
  }

  /** Records a pull-on-demand or proactive delivery so subsequent pushes skip already-sent entries. */
  recordDelivered(vcpu: number, nextIndex: number): void {
    const previous = this.#hydratedIndex.get(vcpu) ?? 0;
    if (nextIndex > previous) {
      this.#hydratedIndex.set(vcpu, nextIndex);
    }
  }

  /**
   * Accounts for one newly appended linked batch. Returns `true` when the batch or member watermark
   * is reached and eligible secondary workers should receive a proactive delta.
   */
  noteLinkedBatch(memberCount: number): boolean {
    this.#totalLinkedBatches += 1;
    this.#pendingLinkedBatches += 1;
    this.#pendingLinkedMembers += Math.max(1, Math.floor(memberCount));
    if (
      this.#pendingLinkedBatches >= this.#batchWatermark
      || this.#pendingLinkedMembers >= this.#memberWatermark
    ) {
      this.#pendingLinkedBatches = 0;
      this.#pendingLinkedMembers = 0;
      return true;
    }
    return false;
  }

  /**
   * Computes non-empty proactive delta windows for `vcpus` given the current shared-module log
   * window `[logBase, logBase + logLength)` and per-message entry cap `chunkLimit`. Advances each
   * worker's recorded hydration index to the planned `nextIndex`.
   */
  planDeltas(
    vcpus: readonly number[],
    logBase: number,
    logLength: number,
    chunkLimit: number,
  ): readonly PlannedHydrationDelta[] {
    if (logLength <= 0 || chunkLimit <= 0 || vcpus.length === 0) return [];
    const plans: PlannedHydrationDelta[] = [];
    for (const vcpu of vcpus) {
      const current = this.#hydratedIndex.get(vcpu);
      if (current === undefined) continue;
      const startOffset = Math.max(0, Math.min(logLength, current - logBase));
      const endOffset = Math.min(logLength, startOffset + chunkLimit);
      if (endOffset <= startOffset) continue;
      const fromIndex = logBase + startOffset;
      const nextIndex = (logBase + endOffset) & 0x7fff_ffff;
      this.#hydratedIndex.set(vcpu, nextIndex);
      plans.push({ vcpu, fromIndex, nextIndex });
    }
    return plans;
  }

  clear(): void {
    this.#hydratedIndex.clear();
    this.#pendingLinkedBatches = 0;
    this.#pendingLinkedMembers = 0;
    this.#totalLinkedBatches = 0;
  }
}
