use std::cell::RefCell;

use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use sha1::Sha1;
use sha2::{Digest, Sha224, Sha256, Sha384, Sha512, Sha512_224, Sha512_256};

use crate::alloc::{read_slice, write_slice};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum DigestAlg {
    Sha1 = 1,
    Sha224 = 2,
    Sha256 = 3,
    Sha384 = 4,
    Sha512 = 5,
    Sha512_224 = 6,
    Sha512_256 = 7,
}

impl DigestAlg {
    pub fn from_u32(value: u32) -> Option<Self> {
        match value {
            1 => Some(Self::Sha1),
            2 => Some(Self::Sha224),
            3 => Some(Self::Sha256),
            4 => Some(Self::Sha384),
            5 => Some(Self::Sha512),
            6 => Some(Self::Sha512_224),
            7 => Some(Self::Sha512_256),
            _ => None,
        }
    }

    pub const fn output_len(self) -> usize {
        match self {
            Self::Sha1 => 20,
            Self::Sha224 | Self::Sha512_224 => 28,
            Self::Sha256 | Self::Sha512_256 => 32,
            Self::Sha384 => 48,
            Self::Sha512 => 64,
        }
    }
}

#[derive(Clone)]
enum HashState {
    Sha1(Sha1),
    Sha224(Sha224),
    Sha256(Sha256),
    Sha384(Sha384),
    Sha512(Sha512),
    Sha512_224(Sha512_224),
    Sha512_256(Sha512_256),
}

impl HashState {
    fn new(alg: DigestAlg) -> Self {
        match alg {
            DigestAlg::Sha1 => Self::Sha1(Sha1::new()),
            DigestAlg::Sha224 => Self::Sha224(Sha224::new()),
            DigestAlg::Sha256 => Self::Sha256(Sha256::new()),
            DigestAlg::Sha384 => Self::Sha384(Sha384::new()),
            DigestAlg::Sha512 => Self::Sha512(Sha512::new()),
            DigestAlg::Sha512_224 => Self::Sha512_224(Sha512_224::new()),
            DigestAlg::Sha512_256 => Self::Sha512_256(Sha512_256::new()),
        }
    }

    fn update(&mut self, bytes: &[u8]) {
        match self {
            Self::Sha1(h) => h.update(bytes),
            Self::Sha224(h) => h.update(bytes),
            Self::Sha256(h) => h.update(bytes),
            Self::Sha384(h) => h.update(bytes),
            Self::Sha512(h) => h.update(bytes),
            Self::Sha512_224(h) => h.update(bytes),
            Self::Sha512_256(h) => h.update(bytes),
        }
    }

    fn finalize_into(self, out: &mut [u8]) -> Option<usize> {
        let len = self.output_len();
        if out.len() < len {
            return None;
        }
        match self {
            Self::Sha1(h) => out[..len].copy_from_slice(&h.finalize()),
            Self::Sha224(h) => out[..len].copy_from_slice(&h.finalize()),
            Self::Sha256(h) => out[..len].copy_from_slice(&h.finalize()),
            Self::Sha384(h) => out[..len].copy_from_slice(&h.finalize()),
            Self::Sha512(h) => out[..len].copy_from_slice(&h.finalize()),
            Self::Sha512_224(h) => out[..len].copy_from_slice(&h.finalize()),
            Self::Sha512_256(h) => out[..len].copy_from_slice(&h.finalize()),
        }
        Some(len)
    }

    const fn output_len(&self) -> usize {
        match self {
            Self::Sha1(_) => 20,
            Self::Sha224(_) | Self::Sha512_224(_) => 28,
            Self::Sha256(_) | Self::Sha512_256(_) => 32,
            Self::Sha384(_) => 48,
            Self::Sha512(_) => 64,
        }
    }
}

enum HmacState {
    Sha1(Hmac<Sha1>),
    Sha224(Hmac<Sha224>),
    Sha256(Hmac<Sha256>),
    Sha384(Hmac<Sha384>),
    Sha512(Hmac<Sha512>),
    Sha512_224(Hmac<Sha512_224>),
    Sha512_256(Hmac<Sha512_256>),
}

impl HmacState {
    fn new(alg: DigestAlg, key: &[u8]) -> Option<Self> {
        match alg {
            DigestAlg::Sha1 => Hmac::<Sha1>::new_from_slice(key).ok().map(Self::Sha1),
            DigestAlg::Sha224 => Hmac::<Sha224>::new_from_slice(key).ok().map(Self::Sha224),
            DigestAlg::Sha256 => Hmac::<Sha256>::new_from_slice(key).ok().map(Self::Sha256),
            DigestAlg::Sha384 => Hmac::<Sha384>::new_from_slice(key).ok().map(Self::Sha384),
            DigestAlg::Sha512 => Hmac::<Sha512>::new_from_slice(key).ok().map(Self::Sha512),
            DigestAlg::Sha512_224 => Hmac::<Sha512_224>::new_from_slice(key)
                .ok()
                .map(Self::Sha512_224),
            DigestAlg::Sha512_256 => Hmac::<Sha512_256>::new_from_slice(key)
                .ok()
                .map(Self::Sha512_256),
        }
    }

    fn update(&mut self, bytes: &[u8]) {
        match self {
            Self::Sha1(h) => h.update(bytes),
            Self::Sha224(h) => h.update(bytes),
            Self::Sha256(h) => h.update(bytes),
            Self::Sha384(h) => h.update(bytes),
            Self::Sha512(h) => h.update(bytes),
            Self::Sha512_224(h) => h.update(bytes),
            Self::Sha512_256(h) => h.update(bytes),
        }
    }

    fn finalize_into(self, out: &mut [u8]) -> Option<usize> {
        let len = self.output_len();
        if out.len() < len {
            return None;
        }
        match self {
            Self::Sha1(h) => out[..len].copy_from_slice(&h.finalize().into_bytes()),
            Self::Sha224(h) => out[..len].copy_from_slice(&h.finalize().into_bytes()),
            Self::Sha256(h) => out[..len].copy_from_slice(&h.finalize().into_bytes()),
            Self::Sha384(h) => out[..len].copy_from_slice(&h.finalize().into_bytes()),
            Self::Sha512(h) => out[..len].copy_from_slice(&h.finalize().into_bytes()),
            Self::Sha512_224(h) => out[..len].copy_from_slice(&h.finalize().into_bytes()),
            Self::Sha512_256(h) => out[..len].copy_from_slice(&h.finalize().into_bytes()),
        }
        Some(len)
    }

    const fn output_len(&self) -> usize {
        match self {
            Self::Sha1(_) => 20,
            Self::Sha224(_) | Self::Sha512_224(_) => 28,
            Self::Sha256(_) | Self::Sha512_256(_) => 32,
            Self::Sha384(_) => 48,
            Self::Sha512(_) => 64,
        }
    }
}

struct HandleTable<T> {
    slots: Vec<Option<T>>,
    free_list: Vec<u32>,
}

impl<T> HandleTable<T> {
    const fn new() -> Self {
        Self {
            slots: Vec::new(),
            free_list: Vec::new(),
        }
    }

    fn insert(&mut self, value: T) -> u32 {
        if let Some(index) = self.free_list.pop() {
            self.slots[index as usize] = Some(value);
            index + 1
        } else {
            let index = self.slots.len() as u32;
            self.slots.push(Some(value));
            index + 1
        }
    }

    fn get(&self, handle: u32) -> Option<&T> {
        let index = handle.checked_sub(1)? as usize;
        self.slots.get(index)?.as_ref()
    }

    fn get_mut(&mut self, handle: u32) -> Option<&mut T> {
        let index = handle.checked_sub(1)? as usize;
        self.slots.get_mut(index)?.as_mut()
    }

    fn take(&mut self, handle: u32) -> Option<T> {
        let index = handle.checked_sub(1)?;
        let value = self.slots.get_mut(index as usize)?.take()?;
        self.free_list.push(index);
        Some(value)
    }
}

thread_local! {
    static HASH_TABLE: RefCell<HandleTable<HashState>> = const { RefCell::new(HandleTable::new()) };
    static HMAC_TABLE: RefCell<HandleTable<HmacState>> = const { RefCell::new(HandleTable::new()) };
}

#[no_mangle]
pub extern "C" fn fc_hash_new(alg: u32) -> u32 {
    let Some(alg) = DigestAlg::from_u32(alg) else {
        return 0;
    };
    HASH_TABLE.with(|table| table.borrow_mut().insert(HashState::new(alg)))
}

#[no_mangle]
pub extern "C" fn fc_hash_clone(handle: u32) -> u32 {
    HASH_TABLE.with(|table| {
        let mut table = table.borrow_mut();
        let Some(cloned) = table.get(handle).cloned() else {
            return 0;
        };
        table.insert(cloned)
    })
}

/// # Safety
/// `ptr` must be valid for reads of `len` bytes when `len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fc_hash_update(handle: u32, ptr: *const u8, len: usize) -> i32 {
    // SAFETY: caller guarantees readability of `(ptr, len)`.
    let Some(bytes) = (unsafe { read_slice(ptr, len) }) else {
        return -1;
    };
    HASH_TABLE.with(|table| {
        let mut table = table.borrow_mut();
        let Some(state) = table.get_mut(handle) else {
            return -1;
        };
        state.update(bytes);
        0
    })
}

/// Finalizes and consumes `handle`, writing the digest to `out_ptr[..out_len]`.
/// Returns the digest byte length on success, or `-1` on error.
///
/// # Safety
/// `out_ptr` must be valid for writes of `out_len` bytes when `out_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fc_hash_final(handle: u32, out_ptr: *mut u8, out_len: usize) -> i32 {
    // SAFETY: caller guarantees writability of `(out_ptr, out_len)`.
    let Some(out) = (unsafe { write_slice(out_ptr, out_len) }) else {
        return -1;
    };
    HASH_TABLE.with(|table| {
        let Some(state) = table.borrow_mut().take(handle) else {
            return -1;
        };
        state
            .finalize_into(out)
            .map_or(-1, |written| written as i32)
    })
}

#[no_mangle]
pub extern "C" fn fc_hash_free(handle: u32) {
    HASH_TABLE.with(|table| {
        let _ = table.borrow_mut().take(handle);
    });
}

/// # Safety
/// `key_ptr` must be valid for reads of `key_len` bytes when `key_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fc_hmac_new(alg: u32, key_ptr: *const u8, key_len: usize) -> u32 {
    let Some(alg) = DigestAlg::from_u32(alg) else {
        return 0;
    };
    // SAFETY: caller guarantees readability of `(key_ptr, key_len)`.
    let Some(key) = (unsafe { read_slice(key_ptr, key_len) }) else {
        return 0;
    };
    let Some(state) = HmacState::new(alg, key) else {
        return 0;
    };
    HMAC_TABLE.with(|table| table.borrow_mut().insert(state))
}

/// # Safety
/// `ptr` must be valid for reads of `len` bytes when `len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fc_hmac_update(handle: u32, ptr: *const u8, len: usize) -> i32 {
    // SAFETY: caller guarantees readability of `(ptr, len)`.
    let Some(bytes) = (unsafe { read_slice(ptr, len) }) else {
        return -1;
    };
    HMAC_TABLE.with(|table| {
        let mut table = table.borrow_mut();
        let Some(state) = table.get_mut(handle) else {
            return -1;
        };
        state.update(bytes);
        0
    })
}

/// Finalizes and consumes `handle`, writing the MAC to `out_ptr[..out_len]`.
/// Returns the digest byte length on success, or `-1` on error.
///
/// # Safety
/// `out_ptr` must be valid for writes of `out_len` bytes when `out_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fc_hmac_final(handle: u32, out_ptr: *mut u8, out_len: usize) -> i32 {
    // SAFETY: caller guarantees writability of `(out_ptr, out_len)`.
    let Some(out) = (unsafe { write_slice(out_ptr, out_len) }) else {
        return -1;
    };
    HMAC_TABLE.with(|table| {
        let Some(state) = table.borrow_mut().take(handle) else {
            return -1;
        };
        state
            .finalize_into(out)
            .map_or(-1, |written| written as i32)
    })
}

#[no_mangle]
pub extern "C" fn fc_hmac_free(handle: u32) {
    HMAC_TABLE.with(|table| {
        let _ = table.borrow_mut().take(handle);
    });
}

/// Computes PBKDF2-HMAC for the selected digest algorithm into `out_ptr[..out_len]`.
/// Returns `0` on success, or `-1` on invalid arguments.
///
/// # Safety
/// `pass_ptr`, `salt_ptr` must be readable for `pass_len` / `salt_len` bytes;
/// `out_ptr` must be writable for `out_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn fc_pbkdf2(
    alg: u32,
    pass_ptr: *const u8,
    pass_len: usize,
    salt_ptr: *const u8,
    salt_len: usize,
    iterations: u32,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    if iterations == 0 || out_len == 0 {
        return -1;
    }
    let Some(alg) = DigestAlg::from_u32(alg) else {
        return -1;
    };
    // SAFETY: caller guarantees input/output slice validity.
    let (Some(password), Some(salt), Some(out)) = (
        unsafe { read_slice(pass_ptr, pass_len) },
        unsafe { read_slice(salt_ptr, salt_len) },
        unsafe { write_slice(out_ptr, out_len) },
    ) else {
        return -1;
    };
    match alg {
        DigestAlg::Sha1 => pbkdf2_hmac::<Sha1>(password, salt, iterations, out),
        DigestAlg::Sha224 => pbkdf2_hmac::<Sha224>(password, salt, iterations, out),
        DigestAlg::Sha256 => pbkdf2_hmac::<Sha256>(password, salt, iterations, out),
        DigestAlg::Sha384 => pbkdf2_hmac::<Sha384>(password, salt, iterations, out),
        DigestAlg::Sha512 => pbkdf2_hmac::<Sha512>(password, salt, iterations, out),
        DigestAlg::Sha512_224 => pbkdf2_hmac::<Sha512_224>(password, salt, iterations, out),
        DigestAlg::Sha512_256 => pbkdf2_hmac::<Sha512_256>(password, salt, iterations, out),
    }
    0
}

pub fn digest_len(alg: DigestAlg) -> usize {
    alg.output_len()
}
