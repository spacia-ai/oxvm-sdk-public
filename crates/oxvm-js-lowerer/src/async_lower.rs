use rustc_hash::FxHashMap;
use swc_atoms::Atom;
use swc_common::{Mark, SyntaxContext, DUMMY_SP};
use swc_ecma_ast::*;
use swc_ecma_transformer::es2017_async_to_generator;
use swc_ecma_transforms_base::{
    fixer::fixer,
    helpers::{inject_helpers, Helpers, HELPERS},
    hygiene::hygiene,
    resolver,
};
use swc_ecma_visit::{Visit, VisitMut, VisitMutWith, VisitWith};

use crate::{
    protocol::LowerError,
    source_markers::{is_empty_native_async_arrow, is_empty_native_async_function},
    uid::UidAllocator,
};

#[derive(Default)]
struct AsyncPresence {
    has_non_empty_async: bool,
    has_empty_async: bool,
}

impl Visit for AsyncPresence {
    fn visit_function(&mut self, n: &Function) {
        if n.is_async {
            if is_empty_native_async_function(n) {
                self.has_empty_async = true;
            } else {
                self.has_non_empty_async = true;
            }
        }
        n.visit_children_with(self);
    }

    fn visit_arrow_expr(&mut self, n: &ArrowExpr) {
        if n.is_async {
            if is_empty_native_async_arrow(n) {
                self.has_empty_async = true;
            } else {
                self.has_non_empty_async = true;
            }
        }
        n.visit_children_with(self);
    }
}

/// Checks whether a program contains any async function or async arrow that
/// requires generator lowering (excluding empty native async intrinsics).
pub fn needs_async_lowering(program: &Program) -> bool {
    let mut scan = AsyncPresence::default();
    program.visit_with(&mut scan);
    scan.has_non_empty_async
}

/// Conditionally lowers non-empty `async` functions and `async function*`
/// generators in-place inside the existing AST while preserving empty native
/// `async function() {}`, `async () => {}`, and `async function*() {}`
/// expressions without reparsing or reprinting.
pub fn lower_async_functions_in_place(
    program: &mut Program,
    uid: &mut UidAllocator,
) -> Result<bool, LowerError> {
    let mut scan = AsyncPresence::default();
    program.visit_with(&mut scan);
    if !scan.has_non_empty_async {
        return Ok(false);
    }

    let mut stashed: FxHashMap<Atom, Expr> = FxHashMap::default();
    if scan.has_empty_async {
        let mut stasher = StashEmptyAsync {
            uid,
            stashed: &mut stashed,
        };
        program.visit_mut_with(&mut stasher);
    }

    let unresolved_mark = Mark::new();
    let top_level_mark = Mark::new();
    let unresolved_ctxt = SyntaxContext::empty().apply_mark(unresolved_mark);

    program.visit_mut_with(&mut ClearSyntaxContext);
    HELPERS.set(&Helpers::new(false), || {
        program.mutate(resolver(unresolved_mark, top_level_mark, false));
        program.mutate(es2017_async_to_generator(unresolved_ctxt, false));
        program.mutate(inject_helpers(unresolved_mark));
        program.mutate(hygiene());
        program.mutate(fixer(None));
    });

    if !stashed.is_empty() {
        let mut restorer = RestoreEmptyAsync {
            stashed: &mut stashed,
        };
        program.visit_mut_with(&mut restorer);
        if !stashed.is_empty() {
            return Err(LowerError::Protocol(
                "Compiler lost an empty async-function identity".to_string(),
            ));
        }
    }

    Ok(true)
}

struct StashEmptyAsync<'a> {
    uid: &'a mut UidAllocator,
    stashed: &'a mut FxHashMap<Atom, Expr>,
}

impl VisitMut for StashEmptyAsync<'_> {
    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        let is_empty_async = match expr {
            Expr::Fn(fn_expr) => is_empty_native_async_function(&fn_expr.function),
            Expr::Arrow(arrow) => is_empty_native_async_arrow(arrow),
            _ => false,
        };
        if is_empty_async {
            let span = match expr {
                Expr::Fn(f) => f.function.span,
                Expr::Arrow(a) => a.span,
                _ => DUMMY_SP,
            };
            let placeholder_name = self.uid.next_name("nativeAsyncFunction");
            let original = std::mem::replace(
                expr,
                Expr::Call(CallExpr {
                    span,
                    ctxt: Default::default(),
                    callee: Callee::Expr(Box::new(Expr::Ident(Ident::new_no_ctxt(
                        placeholder_name.clone(),
                        span,
                    )))),
                    args: Vec::new(),
                    type_args: None,
                }),
            );
            self.stashed.insert(placeholder_name, original);
            return;
        }
        expr.visit_mut_children_with(self);
    }
}

struct ClearSyntaxContext;

impl VisitMut for ClearSyntaxContext {
    fn visit_mut_syntax_context(&mut self, ctxt: &mut SyntaxContext) {
        *ctxt = SyntaxContext::empty();
    }
}

struct RestoreEmptyAsync<'a> {
    stashed: &'a mut FxHashMap<Atom, Expr>,
}

impl VisitMut for RestoreEmptyAsync<'_> {
    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        if let Expr::Call(call) = expr {
            if call.args.is_empty() {
                if let Callee::Expr(callee_expr) = &call.callee {
                    if let Expr::Ident(ident) = &**callee_expr {
                        if let Some(original) = self.stashed.remove(&ident.sym) {
                            *expr = original;
                            return;
                        }
                    }
                }
            }
        }
        expr.visit_mut_children_with(self);
    }
}
