use std::collections::BTreeMap;

use swc_atoms::Atom;
use swc_common::DUMMY_SP;
use swc_ecma_ast::*;
use swc_ecma_visit::{Visit, VisitMut, VisitMutWith, VisitWith};

use crate::uid::UidAllocator;

/// Lowers `async` arrow functions referencing `super` in a `Module`.
pub fn lower_async_super_module(module: &mut Module, uid: &mut UidAllocator) -> bool {
    let mut pass = AsyncSuperPass {
        uid,
        changed: false,
    };
    module.visit_mut_with(&mut pass);
    pass.changed
}

/// Lowers `async` arrow functions referencing `super` in a `Script`.
pub fn lower_async_super_script(script: &mut Script, uid: &mut UidAllocator) -> bool {
    let mut pass = AsyncSuperPass {
        uid,
        changed: false,
    };
    script.visit_mut_with(&mut pass);
    pass.changed
}

struct AsyncSuperPass<'a> {
    uid: &'a mut UidAllocator,
    changed: bool,
}

impl AsyncSuperPass<'_> {
    fn process_body(&mut self, body: &mut FunctionBody) {
        if !contains_async_super_arrow(body) {
            return;
        }
        let mut hoists = HoistedBindings::default();
        let mut rewriter = AsyncArrowRewriter {
            uid: self.uid,
            hoists: &mut hoists,
            changed: false,
        };
        body.visit_mut_with(&mut rewriter);
        if rewriter.changed {
            self.changed = true;
            hoists.prepend_to(body);
        }
    }
}

impl VisitMut for AsyncSuperPass<'_> {
    fn visit_mut_function(&mut self, n: &mut Function) {
        n.visit_mut_children_with(self);
        if let Some(body) = n.body.as_mut() {
            self.process_body(body);
        }
    }

    fn visit_mut_constructor(&mut self, n: &mut Constructor) {
        n.visit_mut_children_with(self);
        if let Some(body) = n.body.as_mut() {
            self.process_body(body);
        }
    }
}

#[derive(Default)]
struct HoistedBindings {
    this_ident: Option<Atom>,
    args_ident: Option<Atom>,
    super_gets: BTreeMap<Atom, Atom>,
    super_computed_get: Option<Atom>,
}

impl HoistedBindings {
    fn ensure_this(&mut self, uid: &mut UidAllocator) -> Atom {
        self.this_ident
            .get_or_insert_with(|| uid.next_name("this"))
            .clone()
    }

    fn ensure_args(&mut self, uid: &mut UidAllocator) -> Atom {
        self.args_ident
            .get_or_insert_with(|| uid.next_name("arguments"))
            .clone()
    }

    fn ensure_super_get(&mut self, prop: &Atom, uid: &mut UidAllocator) -> Atom {
        if let Some(existing) = self.super_gets.get(prop) {
            return existing.clone();
        }
        let name = uid.next_name(&format!("superprop_get_{prop}"));
        self.super_gets.insert(prop.clone(), name.clone());
        name
    }

    fn ensure_super_computed_get(&mut self, uid: &mut UidAllocator) -> Atom {
        self.super_computed_get
            .get_or_insert_with(|| uid.next_name("superprop_get"))
            .clone()
    }

    fn prepend_to(self, body: &mut FunctionBody) {
        let mut decls: Vec<VarDeclarator> = Vec::new();
        if let Some(name) = self.this_ident {
            decls.push(VarDeclarator {
                span: DUMMY_SP,
                name: Pat::Ident(Ident::new_no_ctxt(name, DUMMY_SP).into()),
                init: Some(Box::new(Expr::This(ThisExpr { span: DUMMY_SP }))),
                definite: false,
            });
        }
        if let Some(name) = self.args_ident {
            decls.push(VarDeclarator {
                span: DUMMY_SP,
                name: Pat::Ident(Ident::new_no_ctxt(name, DUMMY_SP).into()),
                init: Some(Box::new(Expr::Ident(Ident::new_no_ctxt(
                    Atom::from("arguments"),
                    DUMMY_SP,
                )))),
                definite: false,
            });
        }
        for (prop, helper_name) in self.super_gets {
            let arrow = Expr::Arrow(ArrowExpr {
                span: DUMMY_SP,
                ctxt: Default::default(),
                params: Vec::new(),
                body: Box::new(ArrowFunctionBody::Expr(Box::new(Expr::SuperProp(
                    SuperPropExpr {
                        span: DUMMY_SP,
                        obj: Super { span: DUMMY_SP },
                        prop: SuperProp::Ident(IdentName::new(prop, DUMMY_SP)),
                    },
                )))),
                is_async: false,
                is_generator: false,
                type_params: None,
                return_type: None,
            });
            decls.push(VarDeclarator {
                span: DUMMY_SP,
                name: Pat::Ident(Ident::new_no_ctxt(helper_name, DUMMY_SP).into()),
                init: Some(Box::new(arrow)),
                definite: false,
            });
        }
        if let Some(helper_name) = self.super_computed_get {
            let key_ident = Ident::new_no_ctxt(Atom::from("_key"), DUMMY_SP);
            let arrow = Expr::Arrow(ArrowExpr {
                span: DUMMY_SP,
                ctxt: Default::default(),
                params: vec![Pat::Ident(key_ident.clone().into())],
                body: Box::new(ArrowFunctionBody::Expr(Box::new(Expr::SuperProp(
                    SuperPropExpr {
                        span: DUMMY_SP,
                        obj: Super { span: DUMMY_SP },
                        prop: SuperProp::Computed(ComputedPropName {
                            span: DUMMY_SP,
                            expr: Box::new(Expr::Ident(key_ident)),
                        }),
                    },
                )))),
                is_async: false,
                is_generator: false,
                type_params: None,
                return_type: None,
            });
            decls.push(VarDeclarator {
                span: DUMMY_SP,
                name: Pat::Ident(Ident::new_no_ctxt(helper_name, DUMMY_SP).into()),
                init: Some(Box::new(arrow)),
                definite: false,
            });
        }
        if decls.is_empty() {
            return;
        }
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
            Stmt::Decl(Decl::Var(Box::new(VarDecl {
                span: DUMMY_SP,
                ctxt: Default::default(),
                kind: VarDeclKind::Var,
                declare: false,
                decls,
            }))),
        );
    }
}

/// Checks if a non-arrow function body contains an `async` arrow that owns a
/// `super` reference (not crossing into nested non-arrow functions/classes).
fn contains_async_super_arrow(body: &FunctionBody) -> bool {
    let mut finder = AsyncSuperFinder {
        in_async_arrow: false,
        found: false,
    };
    body.visit_with(&mut finder);
    finder.found
}

struct AsyncSuperFinder {
    in_async_arrow: bool,
    found: bool,
}

impl Visit for AsyncSuperFinder {
    fn visit_function(&mut self, _: &Function) {}
    fn visit_constructor(&mut self, _: &Constructor) {}
    fn visit_getter_prop(&mut self, _: &GetterProp) {}
    fn visit_setter_prop(&mut self, _: &SetterProp) {}
    fn visit_class(&mut self, _: &Class) {}

    fn visit_arrow_expr(&mut self, n: &ArrowExpr) {
        if self.found {
            return;
        }
        let prev = self.in_async_arrow;
        if n.is_async {
            self.in_async_arrow = true;
        }
        n.visit_children_with(self);
        self.in_async_arrow = prev;
    }

    fn visit_super(&mut self, _: &Super) {
        if self.in_async_arrow {
            self.found = true;
        }
    }
}

fn arrow_uses_super(arrow: &ArrowExpr) -> bool {
    let mut finder = DirectSuperFinder { found: false };
    arrow.visit_children_with(&mut finder);
    finder.found
}

struct DirectSuperFinder {
    found: bool,
}

impl Visit for DirectSuperFinder {
    fn visit_function(&mut self, _: &Function) {}
    fn visit_constructor(&mut self, _: &Constructor) {}
    fn visit_getter_prop(&mut self, _: &GetterProp) {}
    fn visit_setter_prop(&mut self, _: &SetterProp) {}
    fn visit_class(&mut self, _: &Class) {}

    fn visit_super(&mut self, _: &Super) {
        self.found = true;
    }
}

struct AsyncArrowRewriter<'a> {
    uid: &'a mut UidAllocator,
    hoists: &'a mut HoistedBindings,
    changed: bool,
}

impl VisitMut for AsyncArrowRewriter<'_> {
    fn visit_mut_function(&mut self, _: &mut Function) {}
    fn visit_mut_constructor(&mut self, _: &mut Constructor) {}
    fn visit_mut_getter_prop(&mut self, _: &mut GetterProp) {}
    fn visit_mut_setter_prop(&mut self, _: &mut SetterProp) {}
    fn visit_mut_class(&mut self, _: &mut Class) {}

    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        if let Expr::Arrow(arrow) = expr {
            if arrow.is_async && arrow_uses_super(arrow) {
                let mut inner = BodyLexicalRewriter {
                    uid: self.uid,
                    hoists: self.hoists,
                };
                arrow.params.visit_mut_with(&mut inner);
                arrow.body.visit_mut_with(&mut inner);

                let span = arrow.span;
                let params: Vec<Param> = std::mem::take(&mut arrow.params)
                    .into_iter()
                    .map(|pat| Param {
                        span: DUMMY_SP,
                        decorators: Vec::new(),
                        pat,
                    })
                    .collect();
                let body = match std::mem::replace(
                    &mut *arrow.body,
                    ArrowFunctionBody::FunctionBody(FunctionBody {
                        span: DUMMY_SP,
                        stmts: Vec::new(),
                    }),
                ) {
                    ArrowFunctionBody::FunctionBody(block) => block,
                    ArrowFunctionBody::Expr(returned) => FunctionBody {
                        span: DUMMY_SP,
                        stmts: vec![Stmt::Return(ReturnStmt {
                            span: DUMMY_SP,
                            arg: Some(returned),
                        })],
                    },
                };
                *expr = Expr::Fn(FnExpr {
                    ident: None,
                    function: Box::new(Function {
                        params,
                        decorators: Vec::new(),
                        span,
                        ctxt: Default::default(),
                        body: Some(body),
                        is_generator: false,
                        is_async: true,
                        type_params: None,
                        return_type: None,
                        this_param: None,
                    }),
                });
                self.changed = true;
                return;
            }
        }
        expr.visit_mut_children_with(self);
    }
}

struct BodyLexicalRewriter<'a> {
    uid: &'a mut UidAllocator,
    hoists: &'a mut HoistedBindings,
}

impl VisitMut for BodyLexicalRewriter<'_> {
    fn visit_mut_function(&mut self, _: &mut Function) {}
    fn visit_mut_constructor(&mut self, _: &mut Constructor) {}
    fn visit_mut_getter_prop(&mut self, _: &mut GetterProp) {}
    fn visit_mut_setter_prop(&mut self, _: &mut SetterProp) {}
    fn visit_mut_class(&mut self, _: &mut Class) {}

    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        // Rewrite `super.foo(a, b)` -> `_superprop_get_foo().call(_this, a, b)`.
        if let Expr::Call(call) = expr {
            if let Callee::Expr(callee) = &mut call.callee {
                if let Expr::SuperProp(super_prop) = &mut **callee {
                    super_prop.prop.visit_mut_with(self);
                    call.args.visit_mut_with(self);
                    let getter_call = self.build_super_get_call(super_prop);
                    let this_ident = self.hoists.ensure_this(self.uid);
                    let mut new_args = Vec::with_capacity(call.args.len() + 1);
                    new_args.push(ExprOrSpread {
                        spread: None,
                        expr: Box::new(Expr::Ident(Ident::new_no_ctxt(this_ident, DUMMY_SP))),
                    });
                    new_args.append(&mut call.args);
                    *expr = Expr::Call(CallExpr {
                        span: call.span,
                        ctxt: Default::default(),
                        callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                            span: DUMMY_SP,
                            obj: Box::new(getter_call),
                            prop: MemberProp::Ident(IdentName::new(Atom::from("call"), DUMMY_SP)),
                        }))),
                        args: new_args,
                        type_args: None,
                    });
                    return;
                }
            }
        }

        // Rewrite bare `super.foo` / `super[k]` read -> `_superprop_get_foo()`.
        if let Expr::SuperProp(super_prop) = expr {
            super_prop.prop.visit_mut_with(self);
            *expr = self.build_super_get_call(super_prop);
            return;
        }

        // Rewrite `this` -> `_this`.
        if matches!(expr, Expr::This(_)) {
            let this_ident = self.hoists.ensure_this(self.uid);
            *expr = Expr::Ident(Ident::new_no_ctxt(this_ident, DUMMY_SP));
            return;
        }

        // Rewrite `arguments` -> `_arguments`.
        if let Expr::Ident(ident) = expr {
            if ident.sym == "arguments" {
                let args_ident = self.hoists.ensure_args(self.uid);
                ident.sym = args_ident;
                return;
            }
        }

        expr.visit_mut_children_with(self);
    }
}

impl BodyLexicalRewriter<'_> {
    fn build_super_get_call(&mut self, super_prop: &mut SuperPropExpr) -> Expr {
        match &mut super_prop.prop {
            SuperProp::Ident(ident_name) => {
                let helper = self.hoists.ensure_super_get(&ident_name.sym, self.uid);
                Expr::Call(CallExpr {
                    span: super_prop.span,
                    ctxt: Default::default(),
                    callee: Callee::Expr(Box::new(Expr::Ident(Ident::new_no_ctxt(
                        helper, DUMMY_SP,
                    )))),
                    args: Vec::new(),
                    type_args: None,
                })
            }
            SuperProp::Computed(computed) => {
                let helper = self.hoists.ensure_super_computed_get(self.uid);
                let key = std::mem::replace(
                    &mut computed.expr,
                    Box::new(Expr::Lit(Lit::Null(Null { span: DUMMY_SP }))),
                );
                Expr::Call(CallExpr {
                    span: super_prop.span,
                    ctxt: Default::default(),
                    callee: Callee::Expr(Box::new(Expr::Ident(Ident::new_no_ctxt(
                        helper, DUMMY_SP,
                    )))),
                    args: vec![ExprOrSpread {
                        spread: None,
                        expr: key,
                    }],
                    type_args: None,
                })
            }
        }
    }
}
