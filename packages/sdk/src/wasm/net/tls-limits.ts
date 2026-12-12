/**
 * The most trust entries one TLS session takes. The engine's `MAX_EXTRA_ANCHORS` caps the certificates they hold at the
 * same number, and every entry holds at least one, so a full public root bundle (about 150 certificates) plus custom
 * roots fits.
 */
export const MAX_TRUST_ANCHORS = 512;
/** The most bytes of extra trust anchors one TLS session takes (the engine's `MAX_EXTRA_ANCHOR_BYTES`). */
export const MAX_TRUST_BYTES = 2 * 1024 * 1024;
