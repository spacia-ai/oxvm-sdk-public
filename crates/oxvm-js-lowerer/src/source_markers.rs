use swc_common::{BytePos, Span, Spanned, DUMMY_SP};
use swc_ecma_ast::*;
use swc_ecma_visit::{VisitMut, VisitMutWith};

/// Maps UTF-8 byte positions within a single SWC `SourceFile` to UTF-16 code
/// unit offsets expected by JS `String.prototype.slice` (`FunctionSources`).
pub struct Utf16Mapper<'a> {
    source: &'a str,
    base: u32,
    is_ascii: bool,
    /// `(utf8_byte_offset, utf16_offset)` checkpoints for non-ASCII inputs.
    byte_to_utf16: Vec<u32>,
}

impl<'a> Utf16Mapper<'a> {
    pub fn new(source: &'a str, file_start: BytePos) -> Self {
        let is_ascii = source.is_ascii();
        let byte_to_utf16 = if is_ascii {
            Vec::new()
        } else {
            let mut map = vec![0u32; source.len() + 1];
            let mut utf16 = 0u32;
            for (idx, ch) in source.char_indices() {
                map[idx] = utf16;
                utf16 += ch.len_utf16() as u32;
            }
            map[source.len()] = utf16;
            map
        };
        Self {
            source,
            base: file_start.0,
            is_ascii,
            byte_to_utf16,
        }
    }

    fn rel_byte(&self, pos: BytePos) -> Option<usize> {
        if pos.is_dummy() || pos.0 < self.base {
            return None;
        }
        let rel = (pos.0 - self.base) as usize;
        if rel <= self.source.len() {
            Some(rel)
        } else {
            None
        }
    }

    pub fn utf16_offset(&self, rel_byte: usize) -> Option<usize> {
        if rel_byte > self.source.len() {
            return None;
        }
        if self.is_ascii {
            Some(rel_byte)
        } else {
            self.byte_to_utf16.get(rel_byte).map(|v| *v as usize)
        }
    }

    pub fn span_utf16(&self, span: Span, skip_static_prefix: bool) -> Option<(usize, usize)> {
        let mut start = self.rel_byte(span.lo)?;
        let end = self.rel_byte(span.hi)?;
        if start >= end {
            return None;
        }
        if skip_static_prefix {
            let slice = self.source.get(start..end)?;
            let rest = slice.strip_prefix("static")?;
            let ws_len = rest
                .char_indices()
                .find(|(_, ch)| !ch.is_whitespace())
                .map(|(i, _)| i)
                .unwrap_or(rest.len());
            if ws_len == 0 {
                return None;
            }
            start += "static".len() + ws_len;
            if start >= end {
                return None;
            }
        }
        Some((self.utf16_offset(start)?, self.utf16_offset(end)?))
    }
}

pub fn is_empty_native_async_function(function: &Function) -> bool {
    function.is_async
        && function.params.is_empty()
        && function
            .body
            .as_ref()
            .is_some_and(|body| body.stmts.is_empty())
}

pub fn is_empty_native_async_arrow(arrow: &ArrowExpr) -> bool {
    arrow.is_async
        && arrow.params.is_empty()
        && matches!(&*arrow.body, ArrowFunctionBody::FunctionBody(body) if body.stmts.is_empty())
}

fn marker_str_expr(marker: &str, start: usize, end: usize) -> Expr {
    Expr::Lit(Lit::Str(Str {
        span: DUMMY_SP,
        value: format!("{marker}{start}:{end}").into(),
        raw: None,
    }))
}

fn push_directive(body: &mut FunctionBody, marker: &str, start: usize, end: usize) {
    // Insert right after any leading directive string literals (e.g. "use strict")
    // so strict-mode directives stay first and the marker itself remains a directive.
    let insert_at = body
        .stmts
        .iter()
        .take_while(|stmt| {
            matches!(
                stmt,
                Stmt::Expr(ExprStmt { expr, .. }) if matches!(&**expr, Expr::Lit(Lit::Str(_)))
            )
        })
        .count();
    body.stmts.insert(
        insert_at,
        Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(marker_str_expr(marker, start, end)),
        }),
    );
}

pub fn mark_module_sources(module: &mut Module, source: &str, file_start: BytePos, marker: &str) {
    let mapper = Utf16Mapper::new(source, file_start);
    let mut visitor = SourceMarkerVisitor {
        mapper: &mapper,
        marker,
    };
    module.visit_mut_with(&mut visitor);
}

struct SourceMarkerVisitor<'a> {
    mapper: &'a Utf16Mapper<'a>,
    marker: &'a str,
}

impl SourceMarkerVisitor<'_> {
    fn mark_fn_with_span(&self, function: &mut Function, span: Span, skip_static: bool) {
        if is_empty_native_async_function(function) {
            return;
        }
        if let (Some((start, end)), Some(body)) = (
            self.mapper.span_utf16(span, skip_static),
            function.body.as_mut(),
        ) {
            push_directive(body, self.marker, start, end);
        }
    }

    fn mark_class(&self, class: &mut Class) {
        if let Some((start, end)) = self.mapper.span_utf16(class.span, false) {
            class.body.insert(
                0,
                ClassMember::StaticBlock(StaticBlock {
                    span: DUMMY_SP,
                    body: BlockStmt {
                        span: DUMMY_SP,
                        ctxt: Default::default(),
                        stmts: vec![Stmt::Expr(ExprStmt {
                            span: DUMMY_SP,
                            expr: Box::new(marker_str_expr(self.marker, start, end)),
                        })],
                    },
                }),
            );
        }
    }
}

impl VisitMut for SourceMarkerVisitor<'_> {
    fn visit_mut_fn_decl(&mut self, n: &mut FnDecl) {
        let span = n.function.span;
        n.visit_mut_children_with(self);
        self.mark_fn_with_span(&mut n.function, span, false);
    }

    fn visit_mut_fn_expr(&mut self, n: &mut FnExpr) {
        let span = n.function.span;
        n.visit_mut_children_with(self);
        self.mark_fn_with_span(&mut n.function, span, false);
    }

    fn visit_mut_arrow_expr(&mut self, n: &mut ArrowExpr) {
        let span = n.span;
        n.visit_mut_children_with(self);
        if is_empty_native_async_arrow(n) {
            return;
        }
        let Some((start, end)) = self.mapper.span_utf16(span, false) else {
            return;
        };
        match &mut *n.body {
            ArrowFunctionBody::FunctionBody(body) => {
                push_directive(body, self.marker, start, end);
            }
            ArrowFunctionBody::Expr(expr) => {
                let original = std::mem::replace(
                    expr,
                    Box::new(Expr::Lit(Lit::Null(Null { span: DUMMY_SP }))),
                );
                **expr = Expr::Paren(ParenExpr {
                    span: DUMMY_SP,
                    expr: Box::new(Expr::Seq(SeqExpr {
                        span: DUMMY_SP,
                        exprs: vec![Box::new(marker_str_expr(self.marker, start, end)), original],
                    })),
                });
            }
        }
    }

    fn visit_mut_class_decl(&mut self, n: &mut ClassDecl) {
        n.visit_mut_children_with(self);
        self.mark_class(&mut n.class);
    }

    fn visit_mut_class_expr(&mut self, n: &mut ClassExpr) {
        n.visit_mut_children_with(self);
        self.mark_class(&mut n.class);
    }

    fn visit_mut_class_method(&mut self, n: &mut ClassMethod) {
        let span = n.span;
        let is_static = n.is_static;
        n.visit_mut_children_with(self);
        self.mark_fn_with_span(&mut n.function, span, is_static);
    }

    fn visit_mut_private_method(&mut self, n: &mut PrivateMethod) {
        let span = n.span;
        let is_static = n.is_static;
        n.visit_mut_children_with(self);
        self.mark_fn_with_span(&mut n.function, span, is_static);
    }

    fn visit_mut_constructor(&mut self, n: &mut Constructor) {
        let span = n.span;
        n.visit_mut_children_with(self);
        if let (Some((start, end)), Some(body)) =
            (self.mapper.span_utf16(span, false), n.body.as_mut())
        {
            push_directive(body, self.marker, start, end);
        }
    }

    fn visit_mut_method_prop(&mut self, n: &mut MethodProp) {
        // MethodProp's full source range begins at the start of `async` / `*` / key
        // and ends at the closing brace of `n.function`.
        let key_lo = n.key.span().lo;
        let fn_span = n.function.span;
        let span = if !fn_span.lo.is_dummy() && !key_lo.is_dummy() && fn_span.lo < key_lo {
            fn_span
        } else if !key_lo.is_dummy() && !fn_span.hi.is_dummy() {
            Span::new(key_lo.min(fn_span.lo), fn_span.hi)
        } else {
            fn_span
        };
        n.visit_mut_children_with(self);
        self.mark_fn_with_span(&mut n.function, span, false);
    }

    fn visit_mut_getter_prop(&mut self, n: &mut GetterProp) {
        let span = n.span;
        n.visit_mut_children_with(self);
        self.mark_fn_with_span(&mut n.function, span, false);
    }

    fn visit_mut_setter_prop(&mut self, n: &mut SetterProp) {
        let span = n.span;
        n.visit_mut_children_with(self);
        self.mark_fn_with_span(&mut n.function, span, false);
    }
}
