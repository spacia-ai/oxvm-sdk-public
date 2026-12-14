use swc_atoms::Atom;
use swc_common::DUMMY_SP;
use swc_ecma_ast::*;
use swc_ecma_visit::{VisitMut, VisitMutWith};

use crate::uid::UidAllocator;

/// Rewrites top-level `await` and `for await` statements inside the synthetic
/// module generator body. Returns `true` if any top-level await was present.
pub fn lower_top_level_await(
    stmts: &mut Vec<Stmt>,
    runtime_name: &Atom,
    uid: &mut UidAllocator,
) -> bool {
    let mut lowerer = TlaLowerer {
        runtime_name,
        uid,
        found: false,
    };
    stmts.visit_mut_with(&mut lowerer);
    lowerer.found
}

fn runtime_call(runtime_name: &Atom, method: &str, args: Vec<Expr>) -> Expr {
    Expr::Call(CallExpr {
        span: DUMMY_SP,
        ctxt: Default::default(),
        callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
            span: DUMMY_SP,
            obj: Box::new(Expr::Ident(Ident::new_no_ctxt(
                runtime_name.clone(),
                DUMMY_SP,
            ))),
            prop: MemberProp::Ident(IdentName::new(Atom::from(method), DUMMY_SP)),
        }))),
        args: args
            .into_iter()
            .map(|expr| ExprOrSpread {
                spread: None,
                expr: Box::new(expr),
            })
            .collect(),
        type_args: None,
    })
}

fn yield_await(runtime_name: &Atom, expr: Expr) -> Expr {
    Expr::Paren(ParenExpr {
        span: DUMMY_SP,
        expr: Box::new(Expr::Yield(YieldExpr {
            span: DUMMY_SP,
            arg: Some(Box::new(runtime_call(
                runtime_name,
                "awaitValue",
                vec![expr],
            ))),
            delegate: false,
        })),
    })
}

struct TlaLowerer<'a> {
    runtime_name: &'a Atom,
    uid: &'a mut UidAllocator,
    found: bool,
}

impl TlaLowerer<'_> {
    fn build_for_await(&mut self, for_of: ForOfStatementParts) -> Stmt {
        let iterator = self.uid.next_ident("iterator");
        let step = self.uid.next_ident("step");
        let completed = self.uid.next_ident("completed");
        let failed = self.uid.next_ident("failed");
        let error = self.uid.next_ident("error");
        let value = self.uid.next_ident("value");

        let next_call = Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: Default::default(),
            callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                span: DUMMY_SP,
                obj: Box::new(Expr::Ident(iterator.clone())),
                prop: MemberProp::Ident(IdentName::new(Atom::from("next"), DUMMY_SP)),
            }))),
            args: Vec::new(),
            type_args: None,
        });
        let next_yield = yield_await(self.runtime_name, next_call);

        let assignment = match for_of.left {
            ForHead::VarDecl(mut var_decl) => {
                for decl in &mut var_decl.decls {
                    decl.init = Some(Box::new(Expr::Ident(value.clone())));
                }
                Stmt::Decl(Decl::Var(var_decl))
            }
            ForHead::UsingDecl(mut using_decl) => {
                for decl in &mut using_decl.decls {
                    decl.init = Some(Box::new(Expr::Ident(value.clone())));
                }
                Stmt::Decl(Decl::Using(using_decl))
            }
            ForHead::Pat(pat) => Stmt::Expr(ExprStmt {
                span: DUMMY_SP,
                expr: Box::new(Expr::Assign(AssignExpr {
                    span: DUMMY_SP,
                    op: AssignOp::Assign,
                    left: pat_to_assign_target(*pat),
                    right: Box::new(Expr::Ident(value.clone())),
                })),
            }),
        };

        let loop_body = BlockStmt {
            span: DUMMY_SP,
            ctxt: Default::default(),
            stmts: vec![
                Stmt::Expr(ExprStmt {
                    span: DUMMY_SP,
                    expr: Box::new(Expr::Assign(AssignExpr {
                        span: DUMMY_SP,
                        op: AssignOp::Assign,
                        left: AssignTarget::Simple(SimpleAssignTarget::Ident(
                            completed.clone().into(),
                        )),
                        right: Box::new(Expr::Lit(Lit::Bool(Bool {
                            span: DUMMY_SP,
                            value: true,
                        }))),
                    })),
                }),
                Stmt::Decl(Decl::Var(Box::new(VarDecl {
                    span: DUMMY_SP,
                    ctxt: Default::default(),
                    kind: VarDeclKind::Const,
                    declare: false,
                    decls: vec![VarDeclarator {
                        span: DUMMY_SP,
                        name: Pat::Ident(step.clone().into()),
                        init: Some(Box::new(next_yield)),
                        definite: false,
                    }],
                }))),
                Stmt::If(IfStmt {
                    span: DUMMY_SP,
                    test: Box::new(Expr::Member(MemberExpr {
                        span: DUMMY_SP,
                        obj: Box::new(Expr::Ident(step.clone())),
                        prop: MemberProp::Ident(IdentName::new(Atom::from("done"), DUMMY_SP)),
                    })),
                    cons: Box::new(Stmt::Block(BlockStmt {
                        span: DUMMY_SP,
                        ctxt: Default::default(),
                        stmts: vec![
                            Stmt::Expr(ExprStmt {
                                span: DUMMY_SP,
                                expr: Box::new(Expr::Assign(AssignExpr {
                                    span: DUMMY_SP,
                                    op: AssignOp::Assign,
                                    left: AssignTarget::Simple(SimpleAssignTarget::Ident(
                                        completed.clone().into(),
                                    )),
                                    right: Box::new(Expr::Lit(Lit::Bool(Bool {
                                        span: DUMMY_SP,
                                        value: true,
                                    }))),
                                })),
                            }),
                            Stmt::Break(BreakStmt {
                                span: DUMMY_SP,
                                label: None,
                            }),
                        ],
                    })),
                    alt: None,
                }),
                Stmt::Decl(Decl::Var(Box::new(VarDecl {
                    span: DUMMY_SP,
                    ctxt: Default::default(),
                    kind: VarDeclKind::Const,
                    declare: false,
                    decls: vec![VarDeclarator {
                        span: DUMMY_SP,
                        name: Pat::Ident(value.clone().into()),
                        init: Some(Box::new(Expr::Member(MemberExpr {
                            span: DUMMY_SP,
                            obj: Box::new(Expr::Ident(step)),
                            prop: MemberProp::Ident(IdentName::new(Atom::from("value"), DUMMY_SP)),
                        }))),
                        definite: false,
                    }],
                }))),
                Stmt::Expr(ExprStmt {
                    span: DUMMY_SP,
                    expr: Box::new(Expr::Assign(AssignExpr {
                        span: DUMMY_SP,
                        op: AssignOp::Assign,
                        left: AssignTarget::Simple(SimpleAssignTarget::Ident(
                            completed.clone().into(),
                        )),
                        right: Box::new(Expr::Lit(Lit::Bool(Bool {
                            span: DUMMY_SP,
                            value: false,
                        }))),
                    })),
                }),
                assignment,
                *for_of.body,
            ],
        };

        let mut loop_stmt = Stmt::For(ForStmt {
            span: DUMMY_SP,
            init: None,
            test: None,
            update: None,
            body: Box::new(Stmt::Block(loop_body)),
        });
        if let Some(label) = for_of.label {
            loop_stmt = Stmt::Labeled(LabeledStmt {
                span: DUMMY_SP,
                label,
                body: Box::new(loop_stmt),
            });
        }

        let close_call = Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: Default::default(),
            callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                span: DUMMY_SP,
                obj: Box::new(Expr::Ident(iterator.clone())),
                prop: MemberProp::Ident(IdentName::new(Atom::from("close"), DUMMY_SP)),
            }))),
            args: Vec::new(),
            type_args: None,
        });

        Stmt::Block(BlockStmt {
            span: DUMMY_SP,
            ctxt: Default::default(),
            stmts: vec![
                Stmt::Decl(Decl::Var(Box::new(VarDecl {
                    span: DUMMY_SP,
                    ctxt: Default::default(),
                    kind: VarDeclKind::Const,
                    declare: false,
                    decls: vec![VarDeclarator {
                        span: DUMMY_SP,
                        name: Pat::Ident(iterator.into()),
                        init: Some(Box::new(runtime_call(
                            self.runtime_name,
                            "asyncIterator",
                            vec![*for_of.right],
                        ))),
                        definite: false,
                    }],
                }))),
                Stmt::Decl(Decl::Var(Box::new(VarDecl {
                    span: DUMMY_SP,
                    ctxt: Default::default(),
                    kind: VarDeclKind::Let,
                    declare: false,
                    decls: vec![
                        VarDeclarator {
                            span: DUMMY_SP,
                            name: Pat::Ident(completed.clone().into()),
                            init: Some(Box::new(Expr::Lit(Lit::Bool(Bool {
                                span: DUMMY_SP,
                                value: false,
                            })))),
                            definite: false,
                        },
                        VarDeclarator {
                            span: DUMMY_SP,
                            name: Pat::Ident(failed.clone().into()),
                            init: Some(Box::new(Expr::Lit(Lit::Bool(Bool {
                                span: DUMMY_SP,
                                value: false,
                            })))),
                            definite: false,
                        },
                    ],
                }))),
                Stmt::Try(Box::new(TryStmt {
                    span: DUMMY_SP,
                    block: BlockStmt {
                        span: DUMMY_SP,
                        ctxt: Default::default(),
                        stmts: vec![loop_stmt],
                    },
                    handler: Some(CatchClause {
                        span: DUMMY_SP,
                        param: Some(Pat::Ident(error.clone().into())),
                        body: BlockStmt {
                            span: DUMMY_SP,
                            ctxt: Default::default(),
                            stmts: vec![
                                Stmt::Expr(ExprStmt {
                                    span: DUMMY_SP,
                                    expr: Box::new(Expr::Assign(AssignExpr {
                                        span: DUMMY_SP,
                                        op: AssignOp::Assign,
                                        left: AssignTarget::Simple(SimpleAssignTarget::Ident(
                                            failed.clone().into(),
                                        )),
                                        right: Box::new(Expr::Lit(Lit::Bool(Bool {
                                            span: DUMMY_SP,
                                            value: true,
                                        }))),
                                    })),
                                }),
                                Stmt::Throw(ThrowStmt {
                                    span: DUMMY_SP,
                                    arg: Box::new(Expr::Ident(error.clone())),
                                }),
                            ],
                        },
                    }),
                    finalizer: Some(BlockStmt {
                        span: DUMMY_SP,
                        ctxt: Default::default(),
                        stmts: vec![Stmt::If(IfStmt {
                            span: DUMMY_SP,
                            test: Box::new(Expr::Unary(UnaryExpr {
                                span: DUMMY_SP,
                                op: UnaryOp::Bang,
                                arg: Box::new(Expr::Ident(completed)),
                            })),
                            cons: Box::new(Stmt::Try(Box::new(TryStmt {
                                span: DUMMY_SP,
                                block: BlockStmt {
                                    span: DUMMY_SP,
                                    ctxt: Default::default(),
                                    stmts: vec![Stmt::Expr(ExprStmt {
                                        span: DUMMY_SP,
                                        expr: Box::new(yield_await(self.runtime_name, close_call)),
                                    })],
                                },
                                handler: Some(CatchClause {
                                    span: DUMMY_SP,
                                    param: Some(Pat::Ident(error.clone().into())),
                                    body: BlockStmt {
                                        span: DUMMY_SP,
                                        ctxt: Default::default(),
                                        stmts: vec![Stmt::If(IfStmt {
                                            span: DUMMY_SP,
                                            test: Box::new(Expr::Unary(UnaryExpr {
                                                span: DUMMY_SP,
                                                op: UnaryOp::Bang,
                                                arg: Box::new(Expr::Ident(failed)),
                                            })),
                                            cons: Box::new(Stmt::Throw(ThrowStmt {
                                                span: DUMMY_SP,
                                                arg: Box::new(Expr::Ident(error)),
                                            })),
                                            alt: None,
                                        })],
                                    },
                                }),
                                finalizer: None,
                            }))),
                            alt: None,
                        })],
                    }),
                })),
            ],
        })
    }
}

struct ForOfStatementParts {
    label: Option<Ident>,
    left: ForHead,
    right: Box<Expr>,
    body: Box<Stmt>,
}

fn pat_to_assign_target(pat: Pat) -> AssignTarget {
    match pat {
        Pat::Ident(ident) => AssignTarget::Simple(SimpleAssignTarget::Ident(ident)),
        Pat::Expr(expr) => match *expr {
            Expr::Member(m) => AssignTarget::Simple(SimpleAssignTarget::Member(m)),
            Expr::SuperProp(s) => AssignTarget::Simple(SimpleAssignTarget::SuperProp(s)),
            Expr::Paren(p) => AssignTarget::Simple(SimpleAssignTarget::Paren(p)),
            Expr::OptChain(o) => AssignTarget::Simple(SimpleAssignTarget::OptChain(o)),
            other => AssignTarget::Simple(SimpleAssignTarget::Invalid(Invalid {
                span: match other {
                    Expr::Invalid(inv) => inv.span,
                    _ => DUMMY_SP,
                },
            })),
        },
        Pat::Array(arr) => AssignTarget::Pat(AssignTargetPat::Array(arr)),
        Pat::Object(obj) => AssignTarget::Pat(AssignTargetPat::Object(obj)),
        _ => AssignTarget::Simple(SimpleAssignTarget::Invalid(Invalid { span: DUMMY_SP })),
    }
}

impl VisitMut for TlaLowerer<'_> {
    // Stop at nested functions/arrows/getters/setters/constructors/static blocks:
    // awaits inside them are NOT top-level awaits.
    fn visit_mut_function(&mut self, _: &mut Function) {}
    fn visit_mut_arrow_expr(&mut self, _: &mut ArrowExpr) {}
    fn visit_mut_constructor(&mut self, _: &mut Constructor) {}
    fn visit_mut_getter_prop(&mut self, _: &mut GetterProp) {}
    fn visit_mut_setter_prop(&mut self, _: &mut SetterProp) {}
    fn visit_mut_static_block(&mut self, _: &mut StaticBlock) {}

    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        expr.visit_mut_children_with(self);
        if let Expr::Await(await_expr) = expr {
            self.found = true;
            let arg = std::mem::replace(
                &mut await_expr.arg,
                Box::new(Expr::Lit(Lit::Null(Null { span: DUMMY_SP }))),
            );
            *expr = yield_await(self.runtime_name, *arg);
        }
    }

    fn visit_mut_stmt(&mut self, stmt: &mut Stmt) {
        // Handle labeled `for await (...)` before descending into children.
        if let Stmt::Labeled(labeled) = stmt {
            if matches!(&*labeled.body, Stmt::ForOf(for_of) if for_of.is_await) {
                self.found = true;
                let dummy = Stmt::Empty(EmptyStmt { span: DUMMY_SP });
                if let Stmt::Labeled(mut labeled_owned) = std::mem::replace(stmt, dummy) {
                    if let Stmt::ForOf(mut for_of) = *labeled_owned.body {
                        for_of.left.visit_mut_with(self);
                        for_of.right.visit_mut_with(self);
                        for_of.body.visit_mut_with(self);
                        let parts = ForOfStatementParts {
                            label: Some(labeled_owned.label),
                            left: for_of.left,
                            right: for_of.right,
                            body: for_of.body,
                        };
                        *stmt = self.build_for_await(parts);
                        return;
                    }
                    labeled_owned.body.visit_mut_with(self);
                    *stmt = Stmt::Labeled(labeled_owned);
                    return;
                }
            }
        }

        if matches!(stmt, Stmt::ForOf(for_of) if for_of.is_await) {
            self.found = true;
            let dummy = Stmt::Empty(EmptyStmt { span: DUMMY_SP });
            if let Stmt::ForOf(mut for_of) = std::mem::replace(stmt, dummy) {
                for_of.left.visit_mut_with(self);
                for_of.right.visit_mut_with(self);
                for_of.body.visit_mut_with(self);
                let parts = ForOfStatementParts {
                    label: None,
                    left: for_of.left,
                    right: for_of.right,
                    body: for_of.body,
                };
                *stmt = self.build_for_await(parts);
                return;
            }
        }

        stmt.visit_mut_children_with(self);
    }
}
