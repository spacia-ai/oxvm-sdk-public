use std::cell::RefCell;

use zlib_rs::{
    Deflate, DeflateConfig, DeflateError, DeflateFlush, Inflate, InflateError, InflateFlush,
    Method, Status, Strategy,
};

use crate::alloc::{read_slice, write_slice};

pub const Z_OK: i32 = 0;
pub const Z_STREAM_END: i32 = 1;
pub const Z_NEED_DICT: i32 = 2;
pub const Z_STREAM_ERROR: i32 = -2;
pub const Z_DATA_ERROR: i32 = -3;
pub const Z_MEM_ERROR: i32 = -4;
pub const Z_BUF_ERROR: i32 = -5;

enum CodecState {
    Deflate(Deflate),
    Inflate {
        inner: Inflate,
        expect_header: bool,
        window_bits_u8: u8,
    },
}

struct ZlibTable {
    slots: Vec<Option<CodecState>>,
    free_list: Vec<u32>,
    last_consumed: usize,
    last_produced: usize,
    last_msg: &'static str,
}

impl ZlibTable {
    const fn new() -> Self {
        Self {
            slots: Vec::new(),
            free_list: Vec::new(),
            last_consumed: 0,
            last_produced: 0,
            last_msg: "",
        }
    }

    fn insert(&mut self, state: CodecState) -> u32 {
        if let Some(index) = self.free_list.pop() {
            self.slots[index as usize] = Some(state);
            index + 1
        } else {
            let index = self.slots.len() as u32;
            self.slots.push(Some(state));
            index + 1
        }
    }

    fn get_mut(&mut self, handle: u32) -> Option<&mut CodecState> {
        let index = handle.checked_sub(1)? as usize;
        self.slots.get_mut(index)?.as_mut()
    }

    fn remove(&mut self, handle: u32) {
        let Some(index) = handle.checked_sub(1) else {
            return;
        };
        if let Some(slot) = self.slots.get_mut(index as usize) {
            if slot.take().is_some() {
                self.free_list.push(index);
            }
        }
    }
}

thread_local! {
    static ZLIB_TABLE: RefCell<ZlibTable> = const { RefCell::new(ZlibTable::new()) };
}

fn parse_strategy(strategy: i32) -> Option<Strategy> {
    match strategy {
        0 => Some(Strategy::Default),
        1 => Some(Strategy::Filtered),
        2 => Some(Strategy::HuffmanOnly),
        3 => Some(Strategy::Rle),
        4 => Some(Strategy::Fixed),
        _ => None,
    }
}

fn valid_deflate_window_bits(window_bits: i32) -> bool {
    matches!(window_bits, -15..=-9 | 8..=15 | 25..=31)
}

fn parse_inflate_window_bits(window_bits: i32) -> Option<(bool, u8)> {
    match window_bits {
        -15..=-8 => Some((false, (-window_bits) as u8)),
        0 | 8..=15 | 16 | 24..=31 | 32 | 40..=47 => Some((true, window_bits as u8)),
        _ => None,
    }
}

fn parse_deflate_flush(flush: i32) -> Option<DeflateFlush> {
    match flush {
        0 => Some(DeflateFlush::NoFlush),
        1 => Some(DeflateFlush::PartialFlush),
        2 => Some(DeflateFlush::SyncFlush),
        3 => Some(DeflateFlush::FullFlush),
        4 => Some(DeflateFlush::Finish),
        5 => Some(DeflateFlush::Block),
        _ => None,
    }
}

fn parse_inflate_flush(flush: i32) -> Option<InflateFlush> {
    match flush {
        0 => Some(InflateFlush::NoFlush),
        1..=3 => Some(InflateFlush::SyncFlush),
        4 => Some(InflateFlush::Finish),
        5 => Some(InflateFlush::Block),
        6 => Some(InflateFlush::Trees),
        _ => None,
    }
}

fn status_code(status: Status) -> i32 {
    match status {
        Status::Ok => Z_OK,
        Status::BufError => Z_BUF_ERROR,
        Status::StreamEnd => Z_STREAM_END,
    }
}

fn deflate_error_code(error: DeflateError) -> i32 {
    match error {
        DeflateError::StreamError => Z_STREAM_ERROR,
        DeflateError::DataError => Z_DATA_ERROR,
        DeflateError::MemError => Z_MEM_ERROR,
    }
}

fn inflate_error_code(error: InflateError) -> i32 {
    match error {
        InflateError::NeedDict { .. } => Z_NEED_DICT,
        InflateError::StreamError => Z_STREAM_ERROR,
        InflateError::DataError => Z_DATA_ERROR,
        InflateError::MemError => Z_MEM_ERROR,
    }
}

/// Allocates a new deflate (`encode != 0`) or inflate (`encode == 0`) stream.
/// Returns a 1-based handle on success, or `0` on invalid parameters.
#[no_mangle]
pub extern "C" fn fc_zlib_new(
    encode: u32,
    level: i32,
    window_bits: i32,
    mem_level: i32,
    strategy: i32,
) -> u32 {
    let state = if encode != 0 {
        if !(-1..=9).contains(&level)
            || !(1..=9).contains(&mem_level)
            || !valid_deflate_window_bits(window_bits)
        {
            ZLIB_TABLE.with(|table| {
                table.borrow_mut().last_msg = "invalid deflate configuration";
            });
            return 0;
        }
        let Some(strategy) = parse_strategy(strategy) else {
            ZLIB_TABLE.with(|table| {
                table.borrow_mut().last_msg = "invalid deflate strategy";
            });
            return 0;
        };
        let config = DeflateConfig {
            level,
            method: Method::Deflated,
            window_bits,
            mem_level,
            strategy,
        };
        CodecState::Deflate(Deflate::new_with_config(config))
    } else {
        let Some((expect_header, window_bits_u8)) = parse_inflate_window_bits(window_bits) else {
            ZLIB_TABLE.with(|table| {
                table.borrow_mut().last_msg = "invalid inflate windowBits";
            });
            return 0;
        };
        CodecState::Inflate {
            inner: Inflate::new(expect_header, window_bits_u8),
            expect_header,
            window_bits_u8,
        }
    };

    ZLIB_TABLE.with(|table| {
        let mut table = table.borrow_mut();
        table.last_msg = "";
        table.insert(state)
    })
}

/// # Safety
/// `dict_ptr` must be valid for reads of `dict_len` bytes when `dict_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fc_zlib_set_dict(
    handle: u32,
    dict_ptr: *const u8,
    dict_len: usize,
) -> i32 {
    // SAFETY: caller guarantees `dict_ptr` / `dict_len` readability.
    let Some(dict) = (unsafe { read_slice(dict_ptr, dict_len) }) else {
        return Z_STREAM_ERROR;
    };
    ZLIB_TABLE.with(|table| {
        let mut table = table.borrow_mut();
        table.last_msg = "";
        let Some(state) = table.get_mut(handle) else {
            table.last_msg = "invalid zlib handle";
            return Z_STREAM_ERROR;
        };
        match state {
            CodecState::Deflate(deflate) => match deflate.set_dictionary(dict) {
                Ok(_) => Z_OK,
                Err(error) => {
                    table.last_msg = deflate.error_message().unwrap_or(error.as_str());
                    deflate_error_code(error)
                }
            },
            CodecState::Inflate { inner, .. } => match inner.set_dictionary(dict) {
                Ok(_) => Z_OK,
                Err(error) => {
                    table.last_msg = inner.error_message().unwrap_or(error.as_str());
                    inflate_error_code(error)
                }
            },
        }
    })
}

/// # Safety
/// `in_ptr` must be valid for reads of `in_len` bytes when `in_len > 0`;
/// `out_ptr` must be valid for writes of `out_len` bytes when `out_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fc_zlib_step(
    handle: u32,
    in_ptr: *const u8,
    in_len: usize,
    out_ptr: *mut u8,
    out_len: usize,
    flush: i32,
) -> i32 {
    // SAFETY: caller guarantees input/output slice validity.
    let Some(input) = (unsafe { read_slice(in_ptr, in_len) }) else {
        return Z_STREAM_ERROR;
    };
    // SAFETY: caller guarantees output slice writability.
    let Some(output) = (unsafe { write_slice(out_ptr, out_len) }) else {
        return Z_STREAM_ERROR;
    };

    ZLIB_TABLE.with(|table| {
        let mut table = table.borrow_mut();
        table.last_consumed = 0;
        table.last_produced = 0;
        table.last_msg = "";

        let Some(state) = table.get_mut(handle) else {
            table.last_msg = "invalid zlib handle";
            return Z_STREAM_ERROR;
        };

        let (code, consumed, produced, msg) = match state {
            CodecState::Deflate(deflate) => {
                let Some(mode) = parse_deflate_flush(flush) else {
                    table.last_msg = "invalid deflate flush mode";
                    return Z_STREAM_ERROR;
                };
                let prev_in = deflate.total_in();
                let prev_out = deflate.total_out();
                let result = deflate.compress(input, output, mode);
                let consumed = (deflate.total_in() - prev_in) as usize;
                let produced = (deflate.total_out() - prev_out) as usize;
                match result {
                    Ok(status) => (status_code(status), consumed, produced, ""),
                    Err(error) => (
                        deflate_error_code(error),
                        consumed,
                        produced,
                        deflate.error_message().unwrap_or(error.as_str()),
                    ),
                }
            }
            CodecState::Inflate { inner, .. } => {
                let Some(mode) = parse_inflate_flush(flush) else {
                    table.last_msg = "invalid inflate flush mode";
                    return Z_STREAM_ERROR;
                };
                let prev_in = inner.total_in();
                let prev_out = inner.total_out();
                let result = inner.decompress(input, output, mode);
                let consumed = (inner.total_in() - prev_in) as usize;
                let produced = (inner.total_out() - prev_out) as usize;
                match result {
                    Ok(status) => (status_code(status), consumed, produced, ""),
                    Err(error) => (
                        inflate_error_code(error),
                        consumed,
                        produced,
                        inner.error_message().unwrap_or(error.as_str()),
                    ),
                }
            }
        };

        table.last_consumed = consumed;
        table.last_produced = produced;
        table.last_msg = msg;
        code
    })
}

#[no_mangle]
pub extern "C" fn fc_zlib_reset(handle: u32) -> i32 {
    ZLIB_TABLE.with(|table| {
        let mut table = table.borrow_mut();
        table.last_msg = "";
        let Some(state) = table.get_mut(handle) else {
            table.last_msg = "invalid zlib handle";
            return Z_STREAM_ERROR;
        };
        match state {
            CodecState::Deflate(deflate) => deflate.reset(),
            CodecState::Inflate {
                inner,
                expect_header,
                window_bits_u8,
            } => {
                *inner = Inflate::new(*expect_header, *window_bits_u8);
            }
        }
        Z_OK
    })
}

#[no_mangle]
pub extern "C" fn fc_zlib_free(handle: u32) {
    ZLIB_TABLE.with(|table| {
        table.borrow_mut().remove(handle);
    });
}

#[no_mangle]
pub extern "C" fn fc_zlib_last_consumed() -> usize {
    ZLIB_TABLE.with(|table| table.borrow().last_consumed)
}

#[no_mangle]
pub extern "C" fn fc_zlib_last_produced() -> usize {
    ZLIB_TABLE.with(|table| table.borrow().last_produced)
}

#[no_mangle]
pub extern "C" fn fc_zlib_last_msg_ptr() -> *const u8 {
    ZLIB_TABLE.with(|table| table.borrow().last_msg.as_ptr())
}

#[no_mangle]
pub extern "C" fn fc_zlib_last_msg_len() -> usize {
    ZLIB_TABLE.with(|table| table.borrow().last_msg.len())
}
