use swc_atoms::Atom;
use swc_common::{Globals, Mark, SyntaxContext, GLOBALS};
use swc_ecma_ast::*;
use swc_ecma_transforms_base::resolver;
use swc_ecma_visit::{VisitMut, VisitMutWith};

use crate::{
    async_lower::{lower_async_functions_in_place, needs_async_lowering},
    async_super::{lower_async_super_module, lower_async_super_script},
    emit::{emit_program, parse_module, parse_script},
    protocol::{
        EvalLiteralSpan, LowerError, LowerScriptRequest, LowerScriptResponse, ScriptFormat,
    },
    source_markers::Utf16Mapper,
    uid::UidAllocator,
};

pub fn lower_script(req: &LowerScriptRequest) -> Result<LowerScriptResponse, LowerError> {
    let (cm, fm, mut program) = match req.format {
        ScriptFormat::Module => {
            let parsed = parse_module(&req.source, &req.filename)?;
            (parsed.cm, parsed.fm, Program::Module(parsed.ast))
        }
        ScriptFormat::Commonjs => {
            let parsed = parse_script(&req.source, &req.filename, true)?;
            (parsed.cm, parsed.fm, Program::Script(parsed.ast))
        }
        ScriptFormat::Script => {
            let parsed = parse_script(&req.source, &req.filename, false)?;
            (parsed.cm, parsed.fm, Program::Script(parsed.ast))
        }
    };

    let mut uid = UidAllocator::from_ast(&program);
    let import_name = uid.next_name("importLocal");

    let mut rewritten = false;
    if req.source.contains("super") {
        let super_changed = match &mut program {
            Program::Module(m) => lower_async_super_module(m, &mut uid),
            Program::Script(s) => lower_async_super_script(s, &mut uid),
        };
        rewritten |= super_changed;
    }

    let mut eval_literals: Vec<EvalLiteralSpan> = Vec::new();
    let requires_async_lowering = needs_async_lowering(&program);

    GLOBALS.set(&Globals::default(), || {
        if req.rewrite_import || req.collect_eval_literals {
            let unresolved_mark = Mark::new();
            let top_level_mark = Mark::new();
            let unresolved_ctxt = SyntaxContext::empty().apply_mark(unresolved_mark);
            program.mutate(resolver(unresolved_mark, top_level_mark, false));

            let mapper = Utf16Mapper::new(&req.source, fm.start_pos);
            let mut visitor = ScriptImportVisitor {
                import_name: &import_name,
                rewrite_import: req.rewrite_import,
                collect_eval_literals: req.collect_eval_literals,
                unresolved_ctxt,
                mapper: &mapper,
                rewritten: false,
                eval_literals: &mut eval_literals,
            };
            program.visit_mut_with(&mut visitor);
            rewritten |= visitor.rewritten;
            program.visit_mut_with(&mut ClearSyntaxContext);
        }

        if req.lower_async {
            let async_changed = lower_async_functions_in_place(&mut program, &mut uid)?;
            rewritten |= async_changed;
        }

        let emitted = emit_program(
            &cm,
            None,
            &program,
            req.input_source_map.as_deref(),
            Some((&req.filename, &req.source)),
        )?;

        Ok(LowerScriptResponse {
            code: emitted.code,
            map: emitted.map,
            import_name: import_name.to_string(),
            rewritten,
            requires_async_lowering,
            eval_literals,
        })
    })
}

struct ClearSyntaxContext;

impl VisitMut for ClearSyntaxContext {
    fn visit_mut_syntax_context(&mut self, ctxt: &mut SyntaxContext) {
        *ctxt = SyntaxContext::empty();
    }
}

struct ScriptImportVisitor<'a> {
    import_name: &'a Atom,
    rewrite_import: bool,
    collect_eval_literals: bool,
    unresolved_ctxt: SyntaxContext,
    mapper: &'a Utf16Mapper<'a>,
    rewritten: bool,
    eval_literals: &'a mut Vec<EvalLiteralSpan>,
}

impl VisitMut for ScriptImportVisitor<'_> {
    fn visit_mut_call_expr(&mut self, call: &mut CallExpr) {
        call.visit_mut_children_with(self);
        if self.collect_eval_literals && call.args.len() == 1 && call.args[0].spread.is_none() {
            if let Callee::Expr(callee) = &call.callee {
                if let Expr::Ident(ident) = &**callee {
                    if ident.sym == "eval" && ident.ctxt == self.unresolved_ctxt {
                        if let Expr::Lit(Lit::Str(str_lit)) = &*call.args[0].expr {
                            if let Some((start, end)) = self.mapper.span_utf16(str_lit.span, false)
                            {
                                self.eval_literals.push(EvalLiteralSpan {
                                    start,
                                    end,
                                    value: str_lit.value.to_string_lossy().into_owned(),
                                });
                            }
                        }
                    }
                }
            }
        }
        if self.rewrite_import && matches!(call.callee, Callee::Import(_)) {
            call.callee = Callee::Expr(Box::new(Expr::Ident(Ident::new_no_ctxt(
                self.import_name.clone(),
                call.span,
            ))));
            self.rewritten = true;
        }
    }
}
