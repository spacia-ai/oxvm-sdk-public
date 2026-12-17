pub mod alloc;
pub mod hash;
pub mod zlib;

pub const ABI_VERSION: u32 = 1;

#[no_mangle]
pub extern "C" fn fc_abi_version() -> u32 {
    ABI_VERSION
}

#[cfg(test)]
mod tests {
    use super::{fc_abi_version, hash::*, zlib::*, ABI_VERSION};

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn zlib_oneshot(encode: bool, window_bits: i32, level: i32, input: &[u8]) -> Vec<u8> {
        let handle = fc_zlib_new(u32::from(encode), level, window_bits, 8, 0);
        assert_ne!(handle, 0);
        let mut out = Vec::new();
        let mut chunk = vec![0u8; 4096];
        let mut offset = 0usize;
        loop {
            let status = unsafe {
                fc_zlib_step(
                    handle,
                    input[offset..].as_ptr(),
                    input.len() - offset,
                    chunk.as_mut_ptr(),
                    chunk.len(),
                    4, // Z_FINISH
                )
            };
            offset += fc_zlib_last_consumed();
            let produced = fc_zlib_last_produced();
            out.extend_from_slice(&chunk[..produced]);
            if status == Z_STREAM_END {
                break;
            }
            assert!(
                status == Z_OK || status == Z_BUF_ERROR,
                "unexpected status {status}"
            );
        }
        fc_zlib_free(handle);
        out
    }

    #[test]
    fn abi_version_matches() {
        assert_eq!(fc_abi_version(), ABI_VERSION);
    }

    #[test]
    fn zlib_gzip_raw_and_unzip_roundtrip() {
        let payload: Vec<u8> = (0..200_000).map(|i| (i & 255) as u8).collect();
        for &(enc_bits, dec_bits) in &[(15, 15), (31, 31), (31, 47), (15, 47), (-15, -15), (15, 0)]
        {
            let compressed = zlib_oneshot(true, enc_bits, 6, &payload);
            assert!(!compressed.is_empty());
            let decompressed = zlib_oneshot(false, dec_bits, -1, &compressed);
            assert_eq!(decompressed, payload);
        }
    }

    #[test]
    fn zlib_dictionary_and_concatenated_gzip() {
        let dict = b"oxidevm-shared-dictionary-payload-0123456789";
        let payload = b"oxidevm-shared-dictionary-payload-0123456789-tail";

        let enc = fc_zlib_new(1, 6, 15, 8, 0);
        assert_eq!(
            unsafe { fc_zlib_set_dict(enc, dict.as_ptr(), dict.len()) },
            Z_OK
        );
        let mut compressed = vec![0u8; 512];
        let st = unsafe {
            fc_zlib_step(
                enc,
                payload.as_ptr(),
                payload.len(),
                compressed.as_mut_ptr(),
                compressed.len(),
                4,
            )
        };
        assert_eq!(st, Z_STREAM_END);
        compressed.truncate(fc_zlib_last_produced());
        fc_zlib_free(enc);

        let dec = fc_zlib_new(0, -1, 15, 8, 0);
        let mut out = vec![0u8; 512];
        let st1 = unsafe {
            fc_zlib_step(
                dec,
                compressed.as_ptr(),
                compressed.len(),
                out.as_mut_ptr(),
                out.len(),
                4,
            )
        };
        assert_eq!(st1, Z_NEED_DICT);
        let consumed = fc_zlib_last_consumed();
        assert_eq!(
            unsafe { fc_zlib_set_dict(dec, dict.as_ptr(), dict.len()) },
            Z_OK
        );
        let st2 = unsafe {
            fc_zlib_step(
                dec,
                compressed[consumed..].as_ptr(),
                compressed.len() - consumed,
                out.as_mut_ptr(),
                out.len(),
                4,
            )
        };
        assert_eq!(st2, Z_STREAM_END);
        assert_eq!(&out[..fc_zlib_last_produced()], payload);
        fc_zlib_free(dec);

        // Concatenated gzip members using fc_zlib_reset.
        let mut concat = zlib_oneshot(true, 31, 6, b"hello ");
        concat.extend_from_slice(&zlib_oneshot(true, 31, 6, b"world"));
        let g = fc_zlib_new(0, -1, 31, 8, 0);
        let mut result = Vec::new();
        let mut buf = [0u8; 64];
        let mut off = 0usize;
        let st_a = unsafe {
            fc_zlib_step(
                g,
                concat.as_ptr(),
                concat.len(),
                buf.as_mut_ptr(),
                buf.len(),
                4,
            )
        };
        assert_eq!(st_a, Z_STREAM_END);
        off += fc_zlib_last_consumed();
        result.extend_from_slice(&buf[..fc_zlib_last_produced()]);
        assert_eq!(fc_zlib_reset(g), Z_OK);
        let st_b = unsafe {
            fc_zlib_step(
                g,
                concat[off..].as_ptr(),
                concat.len() - off,
                buf.as_mut_ptr(),
                buf.len(),
                4,
            )
        };
        assert_eq!(st_b, Z_STREAM_END);
        result.extend_from_slice(&buf[..fc_zlib_last_produced()]);
        fc_zlib_free(g);
        assert_eq!(result, b"hello world");
    }

    #[test]
    fn nist_sha_and_hmac_vectors() {
        let cases: &[(u32, &str)] = &[
            (1, "a9993e364706816aba3e25717850c26c9cd0d89d"),
            (2, "23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7"),
            (3, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
            (4, "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7"),
            (5, "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"),
            (6, "4634270f707b6a54daae7530460842e20e37ed265ceee9a43e8924aa"),
            (7, "53048e2681941ef99b2e29b76b4c7dabe4c2d0c634fc6d46e0e2f13107e7af23"),
        ];
        for &(alg, expected) in cases {
            let h = fc_hash_new(alg);
            assert_ne!(h, 0);
            assert_eq!(unsafe { fc_hash_update(h, b"a".as_ptr(), 1) }, 0);
            let cloned = fc_hash_clone(h);
            assert_ne!(cloned, 0);
            assert_eq!(unsafe { fc_hash_update(h, b"bc".as_ptr(), 2) }, 0);
            assert_eq!(unsafe { fc_hash_update(cloned, b"bc".as_ptr(), 2) }, 0);
            let mut out1 = [0u8; 64];
            let mut out2 = [0u8; 64];
            let n1 = unsafe { fc_hash_final(h, out1.as_mut_ptr(), out1.len()) };
            let n2 = unsafe { fc_hash_final(cloned, out2.as_mut_ptr(), out2.len()) };
            assert_eq!(n1, n2);
            assert_eq!(hex(&out1[..n1 as usize]), expected);
            assert_eq!(hex(&out2[..n2 as usize]), expected);
        }

        // RFC 4231 Test Case 2 (HMAC-SHA256)
        let key = b"Jefe";
        let data = b"what do ya want for nothing?";
        let hm = unsafe { fc_hmac_new(3, key.as_ptr(), key.len()) };
        assert_ne!(hm, 0);
        assert_eq!(unsafe { fc_hmac_update(hm, data.as_ptr(), data.len()) }, 0);
        let mut mac = [0u8; 64];
        let n = unsafe { fc_hmac_final(hm, mac.as_mut_ptr(), mac.len()) };
        assert_eq!(n, 32);
        assert_eq!(
            hex(&mac[..32]),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn rfc_pbkdf2_vectors() {
        // RFC 6070 PBKDF2-HMAC-SHA1
        let mut dk = [0u8; 20];
        assert_eq!(
            unsafe {
                fc_pbkdf2(
                    1,
                    b"password".as_ptr(),
                    8,
                    b"salt".as_ptr(),
                    4,
                    4096,
                    dk.as_mut_ptr(),
                    dk.len(),
                )
            },
            0
        );
        assert_eq!(hex(&dk), "4b007901b765489abead49d926f721d065a429c1");

        // PBKDF2-HMAC-SHA256 (matching Node crypto.pbkdf2Sync("password", "salt", 1, 32, "sha256"))
        let mut dk256 = [0u8; 32];
        assert_eq!(
            unsafe {
                fc_pbkdf2(
                    3,
                    b"password".as_ptr(),
                    8,
                    b"salt".as_ptr(),
                    4,
                    1,
                    dk256.as_mut_ptr(),
                    dk256.len(),
                )
            },
            0
        );
        assert_eq!(
            hex(&dk256),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
    }
}
