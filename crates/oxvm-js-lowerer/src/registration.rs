use std::collections::HashSet;

use crate::protocol::{ModuleDependency, TransformedSource};

/// Emits the deterministic SystemJS module registration stub without running
/// any JS/Wasm parser or compiler pass on the synthetic wrapper.
pub fn emit_static_registration(
    dependencies: &[ModuleDependency],
    factory_name: &str,
    filename: &str,
) -> TransformedSource {
    let mut unique_deps: Vec<&str> = Vec::with_capacity(dependencies.len());
    let mut seen: HashSet<&str> = HashSet::with_capacity(dependencies.len());
    for dep in dependencies {
        if seen.insert(dep.source.as_str()) {
            unique_deps.push(dep.source.as_str());
        }
    }

    let deps_json = serde_json::to_string(&unique_deps).unwrap_or_else(|_| "[]".to_string());
    let factory_json = serde_json::to_string(factory_name)
        .unwrap_or_else(|_| "\"_instantiateModule\"".to_string());
    let setters = if unique_deps.is_empty() {
        String::new()
    } else {
        vec!["function(){}"; unique_deps.len()].join(",")
    };
    let code = format!(
        "System.register({deps_json},function(_export){{\"use strict\";_export({factory_json},function(r,i){{return i(r);}});return{{setters:[{setters}],execute:function(){{}}}};}});"
    );

    let file_json = serde_json::to_string(filename).unwrap_or_else(|_| "\"\"".to_string());
    let map = format!("{{\"version\":3,\"sources\":[{file_json}],\"names\":[],\"mappings\":\"\"}}");
    TransformedSource { code, map }
}
