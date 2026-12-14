//! Minimal single-pass JS/ESM/TS lowerer compiled to a zero-import WebAssembly module.
#![forbid(unsafe_op_in_unsafe_fn)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

pub mod abi;
pub mod async_lower;
pub mod async_super;
pub mod emit;
pub mod esm_lower;
pub mod inspect;
pub mod protocol;
pub mod registration;
pub mod script_lower;
pub mod source_markers;
pub mod tla;
pub mod ts_strip;
pub mod uid;

use protocol::{
    ErrorPayload, HasDynamicImportResponse, LowerError, LowerModuleMeta, LowerModuleRequest,
    LowerScriptMeta, LowerScriptMetaResponse, LowerScriptRequest, ScriptBindingsResponse,
    StripTypeScriptMeta, StripTypeScriptRequest, MAX_SOURCE_BYTES, OP_HAS_DYNAMIC_IMPORT,
    OP_LOWER_MODULE, OP_LOWER_SCRIPT, OP_SCRIPT_BINDINGS, OP_STRIP_TYPESCRIPT, STATUS_OK,
};

/// Deterministic custom getrandom backend used only on `wasm32-unknown-unknown`
/// (`--cfg getrandom_backend="custom"`) so the Wasm artifact has zero host imports
/// and deterministic hash iteration order.
#[cfg(all(target_arch = "wasm32", getrandom_backend = "custom"))]
#[no_mangle]
unsafe extern "Rust" fn __getrandom_v03_custom(
    dest: *mut u8,
    len: usize,
) -> Result<(), getrandom::Error> {
    if dest.is_null() {
        return Ok(());
    }
    let mut state: u64 = 0x517c_c1b7_2722_0a95;
    for i in 0..len {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        // SAFETY: `getrandom` guarantees `dest` is valid for `len` writable bytes.
        unsafe {
            *dest.add(i) = (state >> 56) as u8;
        }
    }
    Ok(())
}

/// Splits a binary-framed request `[meta_len: u32 LE][meta_json][source_utf8]`
/// without JSON-escaping or unescaping source text.
pub fn split_framed_request(input: &[u8]) -> Result<(&[u8], &str), LowerError> {
    let header: [u8; 4] = input
        .get(0..4)
        .and_then(|s| s.try_into().ok())
        .ok_or_else(|| LowerError::Protocol("Truncated request frame header".to_string()))?;
    let meta_len = u32::from_le_bytes(header) as usize;
    let source_offset = 4usize
        .checked_add(meta_len)
        .ok_or_else(|| LowerError::Protocol("Request metadata length overflow".to_string()))?;
    if source_offset > input.len() {
        return Err(LowerError::Protocol(
            "Truncated request metadata frame".to_string(),
        ));
    }
    let meta = &input[4..source_offset];
    let source_bytes = &input[source_offset..];
    if source_bytes.len() > MAX_SOURCE_BYTES {
        return Err(LowerError::Protocol(format!(
            "Source exceeds {} byte compiler limit",
            MAX_SOURCE_BYTES
        )));
    }
    let source = std::str::from_utf8(source_bytes)
        .map_err(|_| LowerError::Protocol("Request source is not valid UTF-8".to_string()))?;
    Ok((meta, source))
}

/// Encodes `[count: u32 LE]` followed by `[len: u32 LE][bytes]` per field so
/// large generated code and source-map buffers cross Wasm memory with zero JSON escaping.
pub fn encode_framed_fields(fields: &[&[u8]]) -> Result<Vec<u8>, LowerError> {
    let total: usize = 4 + fields.iter().map(|f| 4 + f.len()).sum::<usize>();
    let mut out = Vec::with_capacity(total);
    let count = u32::try_from(fields.len())
        .map_err(|_| LowerError::Protocol("Field count overflow".to_string()))?;
    out.extend_from_slice(&count.to_le_bytes());
    for field in fields {
        let len = u32::try_from(field.len())
            .map_err(|_| LowerError::Protocol("Response field exceeds 4 GiB".to_string()))?;
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(field);
    }
    Ok(out)
}

pub fn dispatch_raw(op: u32, input: &[u8]) -> (i32, Vec<u8>) {
    if input.len() > MAX_SOURCE_BYTES + 4 * 1024 * 1024 {
        return encode_error(LowerError::Protocol(
            "Request payload exceeds compiler limit".to_string(),
        ));
    }

    match dispatch_inner(op, input) {
        Ok(bytes) => (STATUS_OK, bytes),
        Err(err) => encode_error(err),
    }
}

fn dispatch_inner(op: u32, input: &[u8]) -> Result<Vec<u8>, LowerError> {
    match op {
        OP_LOWER_MODULE => {
            let (meta_bytes, source) = split_framed_request(input)?;
            let meta: LowerModuleMeta = serde_json::from_slice(meta_bytes)
                .map_err(|err| LowerError::Protocol(format!("Invalid module metadata: {err}")))?;
            let resp = esm_lower::lower_module(&LowerModuleRequest {
                source: source.to_string(),
                filename: meta.filename,
                source_marker: meta.source_marker,
            })?;
            let shape_json = serde_json::to_vec(&resp.shape)
                .map_err(|err| LowerError::Protocol(format!("Encode failed: {err}")))?;
            encode_framed_fields(&[
                &shape_json,
                resp.registration.code.as_bytes(),
                resp.registration.map.as_bytes(),
                resp.implementation.code.as_bytes(),
                resp.implementation.map.as_bytes(),
            ])
        }
        OP_LOWER_SCRIPT => {
            let (meta_bytes, source) = split_framed_request(input)?;
            let meta: LowerScriptMeta = serde_json::from_slice(meta_bytes)
                .map_err(|err| LowerError::Protocol(format!("Invalid script metadata: {err}")))?;
            let resp = script_lower::lower_script(&LowerScriptRequest {
                source: source.to_string(),
                filename: meta.filename,
                format: meta.format,
                rewrite_import: meta.rewrite_import,
                lower_async: meta.lower_async,
                input_source_map: meta.input_source_map,
                collect_eval_literals: meta.collect_eval_literals,
            })?;
            let meta_json = serde_json::to_vec(&LowerScriptMetaResponse {
                import_name: resp.import_name,
                rewritten: resp.rewritten,
                requires_async_lowering: resp.requires_async_lowering,
                eval_literals: resp.eval_literals,
            })
            .map_err(|err| LowerError::Protocol(format!("Encode failed: {err}")))?;
            encode_framed_fields(&[&meta_json, resp.code.as_bytes(), resp.map.as_bytes()])
        }
        OP_HAS_DYNAMIC_IMPORT => {
            let (_, source) = split_framed_request(input)?;
            let has_dynamic_import = inspect::has_dynamic_import(source)?;
            let meta_json = serde_json::to_vec(&HasDynamicImportResponse { has_dynamic_import })
                .map_err(|err| LowerError::Protocol(format!("Encode failed: {err}")))?;
            encode_framed_fields(&[&meta_json])
        }
        OP_SCRIPT_BINDINGS => {
            let (_, source) = split_framed_request(input)?;
            let bindings = inspect::script_bindings(source);
            let meta_json = serde_json::to_vec(&ScriptBindingsResponse { bindings })
                .map_err(|err| LowerError::Protocol(format!("Encode failed: {err}")))?;
            encode_framed_fields(&[&meta_json])
        }
        OP_STRIP_TYPESCRIPT => {
            let (meta_bytes, source) = split_framed_request(input)?;
            let meta: StripTypeScriptMeta = serde_json::from_slice(meta_bytes)
                .map_err(|err| LowerError::Protocol(format!("Invalid TS metadata: {err}")))?;
            let resp = ts_strip::strip_typescript(&StripTypeScriptRequest {
                source: source.to_string(),
                mode: meta.mode,
                source_url: meta.source_url,
            })?;
            encode_framed_fields(&[resp.code.as_bytes(), resp.map.as_bytes()])
        }
        _ => Err(LowerError::Protocol(format!(
            "Unknown lowerer operation: {op}"
        ))),
    }
}

fn encode_error(err: LowerError) -> (i32, Vec<u8>) {
    let status = err.status_code();
    let payload = serde_json::to_vec(&ErrorPayload {
        message: err.message().to_string(),
    })
    .unwrap_or_else(|_| br#"{"message":"compiler error"}"#.to_vec());
    (status, payload)
}
