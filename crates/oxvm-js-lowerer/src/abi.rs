use std::{alloc::Layout, cell::RefCell, slice};

use crate::{
    dispatch_raw,
    protocol::{ABI_VERSION, STATUS_PROTOCOL_ERROR},
};

thread_local! {
    static LAST_RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn oxjl_abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn oxjl_alloc(len: usize) -> *mut u8 {
    let size = len.max(1);
    let Ok(layout) = Layout::from_size_align(size, 1) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `size >= 1` and alignment is `1`, satisfying `GlobalAlloc::alloc`.
    unsafe { std::alloc::alloc(layout) }
}

/// # Safety
/// `ptr` must have been returned by `oxjl_alloc(len)` and not yet deallocated.
#[no_mangle]
pub unsafe extern "C" fn oxjl_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let size = len.max(1);
    if let Ok(layout) = Layout::from_size_align(size, 1) {
        // SAFETY: caller guarantees `ptr` came from `oxjl_alloc(len)`.
        unsafe { std::alloc::dealloc(ptr, layout) };
    }
}

/// # Safety
/// `req_ptr` must be valid for reads of `req_len` bytes when `req_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn oxjl_run(op: u32, req_ptr: *const u8, req_len: usize) -> i32 {
    let input = if req_len == 0 {
        &[]
    } else if req_ptr.is_null() {
        LAST_RESULT.with(|slot| {
            *slot.borrow_mut() = br#"{"message":"null request pointer"}"#.to_vec();
        });
        return STATUS_PROTOCOL_ERROR;
    } else {
        // SAFETY: caller guarantees `req_ptr` points to `req_len` readable bytes.
        unsafe { slice::from_raw_parts(req_ptr, req_len) }
    };

    let (status, bytes) = dispatch_raw(op, input);
    LAST_RESULT.with(|slot| {
        *slot.borrow_mut() = bytes;
    });
    status
}

#[no_mangle]
pub extern "C" fn oxjl_result_ptr() -> *const u8 {
    LAST_RESULT.with(|slot| slot.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn oxjl_result_len() -> usize {
    LAST_RESULT.with(|slot| slot.borrow().len())
}
