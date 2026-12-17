use std::{alloc::Layout, slice};

#[no_mangle]
pub extern "C" fn fc_alloc(len: usize) -> *mut u8 {
    let size = len.max(1);
    let Ok(layout) = Layout::from_size_align(size, 1) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `size >= 1` and alignment is `1`, satisfying `GlobalAlloc::alloc`.
    unsafe { std::alloc::alloc(layout) }
}

/// # Safety
/// `ptr` must have been returned by `fc_alloc(len)` and not yet deallocated.
#[no_mangle]
pub unsafe extern "C" fn fc_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let size = len.max(1);
    if let Ok(layout) = Layout::from_size_align(size, 1) {
        // SAFETY: caller guarantees `ptr` came from `fc_alloc(len)`.
        unsafe { std::alloc::dealloc(ptr, layout) };
    }
}

/// # Safety
/// When `len > 0`, `ptr` must be valid for reads of `len` bytes.
pub(crate) unsafe fn read_slice<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() {
        return None;
    }
    // SAFETY: caller guarantees `ptr` points to `len` readable bytes.
    Some(unsafe { slice::from_raw_parts(ptr, len) })
}

/// # Safety
/// When `len > 0`, `ptr` must be valid for writes of `len` bytes.
pub(crate) unsafe fn write_slice<'a>(ptr: *mut u8, len: usize) -> Option<&'a mut [u8]> {
    if len == 0 {
        return Some(&mut []);
    }
    if ptr.is_null() {
        return None;
    }
    // SAFETY: caller guarantees `ptr` points to `len` writable bytes.
    Some(unsafe { slice::from_raw_parts_mut(ptr, len) })
}
