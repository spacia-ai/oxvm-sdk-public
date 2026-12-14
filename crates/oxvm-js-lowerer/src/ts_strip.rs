use swc_common::{Globals, Mark, GLOBALS};
use swc_ecma_transforms_base::{fixer::fixer, hygiene::hygiene, resolver};
use swc_ecma_transforms_typescript::{typescript, Config as TsConfig};

use crate::{
    emit::{emit_program, parse_typescript_program},
    protocol::{LowerError, StripTypeScriptRequest, StripTypeScriptResponse, TypeScriptMode},
};

pub fn strip_typescript(
    req: &StripTypeScriptRequest,
) -> Result<StripTypeScriptResponse, LowerError> {
    match req.mode {
        TypeScriptMode::Transform => {
            let filename = req.source_url.as_deref().unwrap_or("");
            let parsed = parse_typescript_program(&req.source, filename)?;
            let mut program = parsed.ast;

            GLOBALS.set(&Globals::default(), || {
                let unresolved_mark = Mark::new();
                let top_level_mark = Mark::new();
                program.mutate(resolver(unresolved_mark, top_level_mark, true));
                program.mutate(typescript(
                    TsConfig {
                        verbatim_module_syntax: true,
                        native_class_properties: true,
                        ..Default::default()
                    },
                    unresolved_mark,
                    top_level_mark,
                ));
                program.mutate(hygiene());
                program.mutate(fixer(Some(&parsed.comments)));
            });

            let emitted = emit_program(
                &parsed.cm,
                Some(&parsed.comments),
                &program,
                None,
                Some((filename, &req.source)),
            )?;
            Ok(StripTypeScriptResponse {
                code: emitted.code,
                map: emitted.map,
            })
        }
    }
}
