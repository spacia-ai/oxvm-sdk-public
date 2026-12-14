use swc_ecma_ast::*;
use swc_ecma_visit::{Visit, VisitWith};

use crate::{
    emit::parse_script,
    protocol::{LowerError, ScriptBindingsKind},
};

const MAX_VISITED_NODES: usize = 1_000_000;

pub fn has_dynamic_import(source: &str) -> Result<bool, LowerError> {
    let parsed = parse_script(source, "<inspect>", false)?;
    let mut finder = DynamicImportFinder::default();
    parsed.ast.visit_with(&mut finder);
    if finder.exceeded_limit {
        return Err(LowerError::Protocol(
            "script syntax tree exceeds admission limit".to_string(),
        ));
    }
    Ok(finder.found)
}

#[derive(Default)]
struct DynamicImportFinder {
    found: bool,
    visited: usize,
    exceeded_limit: bool,
}

impl Visit for DynamicImportFinder {
    fn visit_callee(&mut self, n: &Callee) {
        if self.found || self.exceeded_limit {
            return;
        }
        if matches!(n, Callee::Import(_)) {
            self.found = true;
            return;
        }
        n.visit_children_with(self);
    }

    fn visit_expr(&mut self, n: &Expr) {
        if self.found || self.exceeded_limit {
            return;
        }
        self.visited += 1;
        if self.visited > MAX_VISITED_NODES {
            self.exceeded_limit = true;
            return;
        }
        n.visit_children_with(self);
    }
}

/// Whether a script creates global bindings when it runs as a Script (ADR 0026, 2.12):
/// any top-level declaration, and `var` or a function declaration outside function
/// and class bodies. Returns `Unparsed` when the script does not parse cleanly.
pub fn script_bindings(source: &str) -> ScriptBindingsKind {
    let Ok(parsed) = parse_script(source, "<script-bindings>", false) else {
        return ScriptBindingsKind::Unparsed;
    };
    let mut finder = ScriptBindingsFinder::default();
    for stmt in &parsed.ast.body {
        if finder.found || finder.exceeded_limit {
            break;
        }
        finder.check_stmt(stmt, true);
    }
    if finder.exceeded_limit {
        ScriptBindingsKind::Unparsed
    } else if finder.found {
        ScriptBindingsKind::Global
    } else {
        ScriptBindingsKind::None
    }
}

#[derive(Default)]
struct ScriptBindingsFinder {
    found: bool,
    visited: usize,
    exceeded_limit: bool,
}

impl ScriptBindingsFinder {
    fn tick(&mut self) -> bool {
        self.visited += 1;
        if self.visited > MAX_VISITED_NODES {
            self.exceeded_limit = true;
            return false;
        }
        !self.found
    }

    fn check_stmt(&mut self, stmt: &Stmt, top: bool) {
        if !self.tick() {
            return;
        }
        match stmt {
            Stmt::Decl(decl) => match decl {
                Decl::Var(var) => {
                    if top || var.kind == VarDeclKind::Var {
                        self.found = true;
                    }
                }
                Decl::Fn(_) => {
                    self.found = true;
                }
                Decl::Class(_) => {
                    if top {
                        self.found = true;
                    }
                }
                _ => {}
            },
            Stmt::Block(block) => {
                for inner in &block.stmts {
                    self.check_stmt(inner, false);
                }
            }
            Stmt::With(w) => self.check_stmt(&w.body, false),
            Stmt::Labeled(l) => self.check_stmt(&l.body, false),
            Stmt::If(i) => {
                self.check_stmt(&i.cons, false);
                if let Some(alt) = &i.alt {
                    self.check_stmt(alt, false);
                }
            }
            Stmt::Switch(s) => {
                for case in &s.cases {
                    for cons in &case.cons {
                        self.check_stmt(cons, false);
                    }
                }
            }
            Stmt::Try(t) => {
                for inner in &t.block.stmts {
                    self.check_stmt(inner, false);
                }
                if let Some(handler) = &t.handler {
                    for inner in &handler.body.stmts {
                        self.check_stmt(inner, false);
                    }
                }
                if let Some(finalizer) = &t.finalizer {
                    for inner in &finalizer.stmts {
                        self.check_stmt(inner, false);
                    }
                }
            }
            Stmt::While(w) => self.check_stmt(&w.body, false),
            Stmt::DoWhile(d) => self.check_stmt(&d.body, false),
            Stmt::For(f) => {
                if let Some(VarDeclOrExpr::VarDecl(var)) = &f.init {
                    if var.kind == VarDeclKind::Var {
                        self.found = true;
                        return;
                    }
                }
                self.check_stmt(&f.body, false);
            }
            Stmt::ForIn(f) => {
                if let ForHead::VarDecl(var) = &f.left {
                    if var.kind == VarDeclKind::Var {
                        self.found = true;
                        return;
                    }
                }
                self.check_stmt(&f.body, false);
            }
            Stmt::ForOf(f) => {
                if let ForHead::VarDecl(var) = &f.left {
                    if var.kind == VarDeclKind::Var {
                        self.found = true;
                        return;
                    }
                }
                self.check_stmt(&f.body, false);
            }
            Stmt::Return(_)
            | Stmt::Break(_)
            | Stmt::Continue(_)
            | Stmt::Throw(_)
            | Stmt::Debugger(_)
            | Stmt::Empty(_)
            | Stmt::Expr(_) => {}
        }
    }
}
