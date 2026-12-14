use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const ABI_VERSION: u32 = 1;
pub const MAX_SOURCE_BYTES: usize = 48 * 1024 * 1024;

pub const OP_LOWER_MODULE: u32 = 1;
pub const OP_LOWER_SCRIPT: u32 = 2;
pub const OP_HAS_DYNAMIC_IMPORT: u32 = 3;
pub const OP_SCRIPT_BINDINGS: u32 = 4;
pub const OP_STRIP_TYPESCRIPT: u32 = 5;

pub const STATUS_OK: i32 = 0;
pub const STATUS_SYNTAX_ERROR: i32 = 1;
pub const STATUS_UNSUPPORTED_TYPESCRIPT: i32 = 2;
pub const STATUS_PROTOCOL_ERROR: i32 = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LowerError {
    Syntax(String),
    UnsupportedTypeScript(String),
    Protocol(String),
}

impl LowerError {
    pub fn status_code(&self) -> i32 {
        match self {
            Self::Syntax(_) => STATUS_SYNTAX_ERROR,
            Self::UnsupportedTypeScript(_) => STATUS_UNSUPPORTED_TYPESCRIPT,
            Self::Protocol(_) => STATUS_PROTOCOL_ERROR,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Syntax(msg) | Self::UnsupportedTypeScript(msg) | Self::Protocol(msg) => msg,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransformedSource {
    pub code: String,
    pub map: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleImport {
    pub source: String,
    pub imported: Option<String>,
    pub local: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleExport {
    pub exported: String,
    pub local: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleForward {
    pub source: String,
    pub imported: Option<String>,
    pub exported: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleDependency {
    pub source: String,
    pub attributes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleShape {
    pub imports: Vec<ModuleImport>,
    pub exports: Vec<ModuleExport>,
    pub forwards: Vec<ModuleForward>,
    pub stars: Vec<String>,
    pub dependencies: Vec<ModuleDependency>,
    pub runtime_name: String,
    pub factory_name: String,
    pub top_level_await: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LowerModuleMeta {
    pub filename: String,
    #[serde(default)]
    pub source_marker: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LowerModuleRequest {
    pub source: String,
    pub filename: String,
    pub source_marker: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LowerModuleResponse {
    pub shape: ModuleShape,
    pub registration: TransformedSource,
    pub implementation: TransformedSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptFormat {
    Commonjs,
    Module,
    Script,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LowerScriptMeta {
    pub filename: String,
    pub format: ScriptFormat,
    #[serde(default)]
    pub rewrite_import: bool,
    #[serde(default = "default_true")]
    pub lower_async: bool,
    #[serde(default)]
    pub input_source_map: Option<String>,
    #[serde(default)]
    pub collect_eval_literals: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LowerScriptRequest {
    pub source: String,
    pub filename: String,
    pub format: ScriptFormat,
    pub rewrite_import: bool,
    pub lower_async: bool,
    pub input_source_map: Option<String>,
    pub collect_eval_literals: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LowerScriptMetaResponse {
    pub import_name: String,
    pub rewritten: bool,
    pub requires_async_lowering: bool,
    pub eval_literals: Vec<EvalLiteralSpan>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalLiteralSpan {
    /// UTF-16 code unit start offset of the string literal argument in `source`.
    pub start: usize,
    /// UTF-16 code unit end offset of the string literal argument in `source`.
    pub end: usize,
    /// Decoded string value passed to direct `eval("...")`.
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LowerScriptResponse {
    pub code: String,
    pub map: String,
    pub import_name: String,
    pub rewritten: bool,
    pub requires_async_lowering: bool,
    pub eval_literals: Vec<EvalLiteralSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InspectSourceRequest {
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HasDynamicImportResponse {
    pub has_dynamic_import: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptBindingsKind {
    None,
    Global,
    Unparsed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptBindingsResponse {
    pub bindings: ScriptBindingsKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TypeScriptMode {
    Transform,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StripTypeScriptMeta {
    pub mode: TypeScriptMode,
    #[serde(default)]
    pub source_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StripTypeScriptRequest {
    pub source: String,
    pub mode: TypeScriptMode,
    pub source_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StripTypeScriptResponse {
    pub code: String,
    pub map: String,
}
