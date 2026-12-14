use oxvm_js_lowerer::{
    dispatch_raw,
    esm_lower::lower_module,
    inspect::{has_dynamic_import, script_bindings},
    protocol::{
        LowerError, LowerModuleRequest, LowerScriptRequest, ScriptBindingsKind, ScriptFormat,
        StripTypeScriptRequest, TypeScriptMode, OP_LOWER_MODULE, STATUS_PROTOCOL_ERROR,
        STATUS_SYNTAX_ERROR,
    },
    script_lower::lower_script,
    ts_strip::strip_typescript,
};

#[test]
fn lowers_esm_live_bindings_exports_forwards_stars_and_static_registration() {
    let source = r#"
import defVal, { a as aliasA } from "./dep.mjs" with { type: "json" };
import * as ns from "./ns.mjs";
export { aliasA as reExported };
export { x as y } from "./other.mjs";
export * as starNs from "./star.mjs";
export * from "./all.mjs";
export const { left, right: renamed } = { left: 1, right: 2 }, [head] = [3];
export function format(first, { nested } = {}) { return [defVal, aliasA, ns.foo, first, nested]; }
export default function () { return 99; }
"#;
    let resp = lower_module(&LowerModuleRequest {
        source: source.to_string(),
        filename: "/workspace/entry.mjs".to_string(),
        source_marker: None,
    })
    .expect("module should lower");

    assert!(!resp.shape.top_level_await);
    assert_eq!(resp.shape.dependencies.len(), 5);
    assert_eq!(
        resp.shape.dependencies[0]
            .attributes
            .get("type")
            .map(String::as_str),
        Some("json")
    );
    assert_eq!(resp.shape.stars, vec!["./all.mjs".to_string()]);

    let mut exported_names: Vec<&str> = resp
        .shape
        .exports
        .iter()
        .map(|e| e.exported.as_str())
        .collect();
    exported_names.sort();
    assert_eq!(
        exported_names,
        vec!["default", "format", "head", "left", "renamed"]
    );
    assert_eq!(resp.shape.forwards.len(), 3);
    assert!(resp
        .implementation
        .code
        .contains("importBinding(\"defVal\").value"));
    assert!(resp
        .implementation
        .code
        .contains("importBinding(\"aliasA\").value"));
    assert!(resp.implementation.code.contains("defaultName("));
    assert!(resp.registration.code.starts_with("System.register("));
    assert!(resp.registration.code.contains(&resp.shape.factory_name));
}

#[test]
fn detects_and_lowers_top_level_await_only_outside_functions() {
    let tla_cases = [
        ("await Promise.resolve(1); export const x = 1;", true),
        ("for await (const v of []) {} export {};", true),
        ("export default await Promise.resolve(2);", true),
        ("export async function f() { return await 1; }", false),
        (
            "export const g = async () => { for await (const v of []) {} };",
            false,
        ),
        ("export class C { static async m() { await 1; } }", false),
    ];
    for (src, expected) in tla_cases {
        let resp = lower_module(&LowerModuleRequest {
            source: src.to_string(),
            filename: "/m.mjs".to_string(),
            source_marker: None,
        })
        .expect("should lower");
        assert_eq!(resp.shape.top_level_await, expected, "case: {src}");
        if expected {
            assert!(resp.implementation.code.contains("awaitValue("));
        }
    }
}

#[test]
fn gates_direct_lexical_eval_while_allowing_local_literal_reads() {
    let ok = lower_module(&LowerModuleRequest {
        source: r#"
let early;
try { eval("later"); } catch (e) { early = e.name; }
const later = 42;
function inspect(param) { return eval(`param`); }
export { early, inspect };
"#
        .to_string(),
        filename: "/eval.mjs".to_string(),
        source_marker: None,
    });
    assert!(ok.is_ok());

    for bad in [
        r#"const value = "missing"; eval(value);"#,
        r#"const value = 42; eval("value + 1");"#,
        r#"eval("_moduleRuntime");"#,
        r#"import { value } from "./other.mjs"; eval("value");"#,
    ] {
        let err = lower_module(&LowerModuleRequest {
            source: bad.to_string(),
            filename: "/bad.mjs".to_string(),
            source_marker: None,
        })
        .expect_err("direct eval must be refused");
        assert!(
            matches!(err, LowerError::Syntax(ref m) if m.contains("direct lexical eval")),
            "unexpected error for {bad}: {err:?}"
        );
    }
}

#[test]
fn preserves_empty_async_intrinsics_while_lowering_non_empty_async() {
    let source = "const empty = async function() {}; const gen = async function*() {}; const arrow = async () => {}; async function work() { await 1; }";
    let resp = lower_script(&LowerScriptRequest {
        source: source.to_string(),
        filename: "/intrinsics.cjs".to_string(),
        format: ScriptFormat::Commonjs,
        rewrite_import: false,
        lower_async: true,
        input_source_map: None,
        collect_eval_literals: false,
    })
    .expect("should lower");

    let compact: String = resp.code.chars().filter(|c| !c.is_whitespace()).collect();
    assert!(
        compact.contains("constempty=asyncfunction(){}"),
        "{}",
        resp.code
    );
    assert!(
        compact.contains("constgen=asyncfunction*(){}"),
        "{}",
        resp.code
    );
    assert!(compact.contains("constarrow=async()=>{}"), "{}", resp.code);
    assert!(resp.code.contains("_async_to_generator"), "{}", resp.code);
    assert!(resp.code.contains("yield 1"), "{}", resp.code);
}

#[test]
fn skips_async_lowering_for_sync_only_modules() {
    let resp = lower_module(&LowerModuleRequest {
        source: "export const answer = 42; export function add(a, b) { return a + b; }".to_string(),
        filename: "/sync.mjs".to_string(),
        source_marker: Some("oxidevm:source:1:".to_string()),
    })
    .expect("should lower");
    assert!(!resp.implementation.code.contains("_async_to_generator"));
    assert!(resp.implementation.code.contains("oxidevm:source:1:"));
}

#[test]
fn inserts_exact_utf16_function_and_class_source_markers() {
    let source = "const emoji = '😀';\nexport function greet(x) { return x; }\nexport class C {\n  static async make() { return 1; }\n}\n";
    let resp = lower_module(&LowerModuleRequest {
        source: source.to_string(),
        filename: "/utf16.mjs".to_string(),
        source_marker: Some("oxidevm:source:7:".to_string()),
    })
    .expect("should lower");

    let greet_start = source.find("function greet").expect("greet present");
    let greet_utf16_start = source[..greet_start].encode_utf16().count();
    let greet_utf16_end =
        greet_utf16_start + "function greet(x) { return x; }".encode_utf16().count();
    assert!(
        resp.implementation.code.contains(&format!(
            "oxidevm:source:7:{greet_utf16_start}:{greet_utf16_end}"
        )),
        "expected marker in {}",
        resp.implementation.code
    );

    let make_start = source.find("async make()").expect("make present");
    let make_utf16_start = source[..make_start].encode_utf16().count();
    let make_utf16_end = make_utf16_start + "async make() { return 1; }".encode_utf16().count();
    assert!(
        resp.implementation.code.contains(&format!(
            "oxidevm:source:7:{make_utf16_start}:{make_utf16_end}"
        )),
        "expected static-stripped marker in {}",
        resp.implementation.code
    );
}

#[test]
fn lowers_async_super_arrows_and_sloppy_commonjs() {
    let source = r#"
class Parent { async value(v) { return v; } }
class Child extends Parent {
  async run(v) {
    const invoke = fn => fn();
    return await invoke(async () => { await Promise.resolve(); return await super.value(arguments[0]); });
  }
}
with ({ answer: 42 }) { globalThis.answer = answer; }
if (false) return 1;
"#;
    let resp = lower_script(&LowerScriptRequest {
        source: source.to_string(),
        filename: "/super.cjs".to_string(),
        format: ScriptFormat::Commonjs,
        rewrite_import: true,
        lower_async: true,
        input_source_map: None,
        collect_eval_literals: false,
    })
    .expect("sloppy cjs with async super should lower");

    assert!(resp.code.contains("_superprop_get_value"));
    assert!(resp.code.contains("with ({"));
}

#[test]
fn classifies_script_bindings_and_dynamic_imports() {
    assert_eq!(script_bindings("40 + 2"), ScriptBindingsKind::None);
    assert_eq!(script_bindings("{ let x = 1; }"), ScriptBindingsKind::None);
    assert_eq!(script_bindings("var a = 1"), ScriptBindingsKind::Global);
    assert_eq!(
        script_bindings("if (true) { var f = 1; }"),
        ScriptBindingsKind::Global
    );
    assert_eq!(
        script_bindings("{ function g() {} }"),
        ScriptBindingsKind::Global
    );
    assert_eq!(script_bindings("1 +"), ScriptBindingsKind::Unparsed);

    assert_eq!(has_dynamic_import("import('./a.js')"), Ok(true));
    assert_eq!(has_dynamic_import("const x = 1;"), Ok(false));
}

#[test]
fn transforms_typescript_matching_node_24_controls() {
    let resp = strip_typescript(&StripTypeScriptRequest {
        source: "const a: number = 1;\nenum E { A, B }\n".to_string(),
        mode: TypeScriptMode::Transform,
        source_url: Some("x.ts".to_string()),
    })
    .expect("ts transform should succeed");
    assert!(resp.code.contains("const a = 1;"));
    assert!(resp.code.contains("E[\"A\"] = 0"));
    assert!(resp.map.contains("\"sources\":[\"x.ts\"]"));
}

#[test]
fn raw_abi_rejects_malformed_requests_and_syntax_errors_cleanly() {
    let (status, _) = dispatch_raw(999, b"");
    assert_eq!(status, STATUS_PROTOCOL_ERROR);

    let (status, _) = dispatch_raw(OP_LOWER_MODULE, b"\x02\x00");
    assert_eq!(status, STATUS_PROTOCOL_ERROR);

    let meta = br#"{"filename":"/bad.mjs"}"#;
    let src = b"export const = ;";
    let mut framed = Vec::new();
    framed.extend_from_slice(&(meta.len() as u32).to_le_bytes());
    framed.extend_from_slice(meta);
    framed.extend_from_slice(src);
    let (status, body) = dispatch_raw(OP_LOWER_MODULE, &framed);
    assert_eq!(status, STATUS_SYNTAX_ERROR);
    let text = String::from_utf8(body).expect("utf8 error json");
    assert!(text.contains("\"message\""));
}
