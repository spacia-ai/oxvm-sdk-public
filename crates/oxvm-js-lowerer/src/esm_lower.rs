use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};
use swc_atoms::Atom;
use swc_common::{Globals, Mark, SyntaxContext, DUMMY_SP, GLOBALS};
use swc_ecma_ast::*;
use swc_ecma_transforms_base::resolver;
use swc_ecma_visit::{Visit, VisitMut, VisitMutWith, VisitWith};

use crate::{
    async_lower::lower_async_functions_in_place,
    async_super::lower_async_super_module,
    emit::{emit_program, parse_module},
    protocol::{
        LowerError, LowerModuleRequest, LowerModuleResponse, ModuleDependency, ModuleExport,
        ModuleForward, ModuleImport, ModuleShape,
    },
    registration::emit_static_registration,
    source_markers::mark_module_sources,
    tla::lower_top_level_await,
    uid::UidAllocator,
};

pub fn lower_module(req: &LowerModuleRequest) -> Result<LowerModuleResponse, LowerError> {
    let parsed = parse_module(&req.source, &req.filename)?;
    let mut module = parsed.ast;

    let mut uid = UidAllocator::from_ast(&module);
    if req.source.contains("super") {
        lower_async_super_module(&mut module, &mut uid);
    }
    if let Some(marker) = req.source_marker.as_deref() {
        mark_module_sources(&mut module, &req.source, parsed.fm.start_pos, marker);
    }

    let runtime_name = uid.next_name("moduleRuntime");
    let factory_name = uid.next_name("instantiateModule");
    let default_local_name = uid.next_name("defaultExport");

    GLOBALS.set(&Globals::default(), || {
        let unresolved_mark = Mark::new();
        let top_level_mark = Mark::new();
        let unresolved_ctxt = SyntaxContext::empty().apply_mark(unresolved_mark);

        module.visit_mut_with(&mut resolver(unresolved_mark, top_level_mark, false));

        let mut dependencies: Vec<ModuleDependency> = Vec::new();
        let mut imports: Vec<ModuleImport> = Vec::new();
        let mut imported_ids: FxHashSet<Id> = FxHashSet::default();
        let mut module_scope: FxHashMap<Atom, BindingKind> = FxHashMap::default();

        for item in &module.body {
            match item {
                ModuleItem::ModuleDecl(ModuleDecl::Import(decl)) => {
                    dependencies.push(ModuleDependency {
                        source: wtf8_to_string(&decl.src.value),
                        attributes: extract_attributes(decl.with.as_deref()),
                    });
                    let src_str = wtf8_to_string(&decl.src.value);
                    for spec in &decl.specifiers {
                        let (imported, local_ident) = match spec {
                            ImportSpecifier::Namespace(ns) => (None, &ns.local),
                            ImportSpecifier::Default(def) => {
                                (Some("default".to_string()), &def.local)
                            }
                            ImportSpecifier::Named(named) => {
                                let name = match &named.imported {
                                    Some(export_name) => module_export_name_to_string(export_name),
                                    None => named.local.sym.to_string(),
                                };
                                (Some(name), &named.local)
                            }
                        };
                        imported_ids.insert(local_ident.to_id());
                        module_scope.insert(local_ident.sym.clone(), BindingKind::Import);
                        imports.push(ModuleImport {
                            source: src_str.clone(),
                            imported,
                            local: local_ident.sym.to_string(),
                        });
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(decl)) => {
                    if let Some(src) = &decl.src {
                        dependencies.push(ModuleDependency {
                            source: wtf8_to_string(&src.value),
                            attributes: extract_attributes(decl.with.as_deref()),
                        });
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportAll(decl)) => {
                    dependencies.push(ModuleDependency {
                        source: wtf8_to_string(&decl.src.value),
                        attributes: extract_attributes(decl.with.as_deref()),
                    });
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(decl)) => {
                    collect_decl_scope_bindings(&decl.decl, &mut module_scope);
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(decl)) => match &decl.decl {
                    DefaultDecl::Fn(f) => {
                        if let Some(id) = &f.ident {
                            module_scope.insert(id.sym.clone(), BindingKind::Local);
                        }
                    }
                    DefaultDecl::Class(c) => {
                        if let Some(id) = &c.ident {
                            module_scope.insert(id.sym.clone(), BindingKind::Local);
                        }
                    }
                    DefaultDecl::TsInterfaceDecl(_) => {}
                },
                ModuleItem::Stmt(stmt) => {
                    collect_stmt_top_bindings(stmt, &mut module_scope);
                }
                _ => {}
            }
        }

        let mut rewriter = EsmBodyRewriter {
            runtime_name: &runtime_name,
            unresolved_ctxt,
            imported_ids: &imported_ids,
            scopes: vec![module_scope],
            non_arrow_fn_depth: 0,
            error: None,
        };
        for item in &mut module.body {
            if rewriter.error.is_some() {
                break;
            }
            match item {
                ModuleItem::ModuleDecl(ModuleDecl::Import(_))
                | ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(_))
                | ModuleItem::ModuleDecl(ModuleDecl::ExportAll(_)) => {}
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(decl)) => {
                    decl.decl.visit_mut_with(&mut rewriter);
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(decl)) => {
                    decl.decl.visit_mut_with(&mut rewriter);
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(decl)) => {
                    decl.expr.visit_mut_with(&mut rewriter);
                }
                ModuleItem::Stmt(stmt) => {
                    stmt.visit_mut_with(&mut rewriter);
                }
                ModuleItem::ModuleDecl(_) => {}
            }
        }
        if let Some(err) = rewriter.error {
            return Err(err);
        }

        let mut body: Vec<Stmt> = Vec::with_capacity(module.body.len());
        let mut initializers: Vec<Stmt> = Vec::new();
        let mut exports: Vec<ModuleExport> = Vec::new();
        let mut forwards: Vec<ModuleForward> = Vec::new();
        let mut stars: Vec<String> = Vec::new();

        for item in module.body {
            match item {
                ModuleItem::ModuleDecl(ModuleDecl::Import(_)) => {}
                ModuleItem::ModuleDecl(ModuleDecl::ExportAll(all)) => {
                    stars.push(wtf8_to_string(&all.src.value));
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export_decl)) => {
                    for local in collect_outer_decl_bindings(&export_decl.decl) {
                        exports.push(ModuleExport {
                            exported: local.clone(),
                            local,
                        });
                    }
                    body.push(Stmt::Decl(export_decl.decl));
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(named)) => {
                    let src_opt = named.src.as_ref().map(|s| wtf8_to_string(&s.value));
                    for spec in named.specifiers {
                        match spec {
                            ExportSpecifier::Namespace(ns) => {
                                let Some(source) = src_opt.clone() else {
                                    return Err(LowerError::Syntax(
                                        "unsupported module export form".to_string(),
                                    ));
                                };
                                forwards.push(ModuleForward {
                                    source,
                                    imported: None,
                                    exported: module_export_name_to_string(&ns.name),
                                });
                            }
                            ExportSpecifier::Named(spec) => {
                                let orig = module_export_name_to_string(&spec.orig);
                                let exported = spec
                                    .exported
                                    .as_ref()
                                    .map(module_export_name_to_string)
                                    .unwrap_or_else(|| orig.clone());
                                if let Some(source) = src_opt.clone() {
                                    forwards.push(ModuleForward {
                                        source,
                                        imported: Some(orig),
                                        exported,
                                    });
                                } else if let Some(imp) = imports.iter().find(|i| i.local == orig) {
                                    forwards.push(ModuleForward {
                                        source: imp.source.clone(),
                                        imported: imp.imported.clone(),
                                        exported,
                                    });
                                } else {
                                    exports.push(ModuleExport {
                                        local: orig,
                                        exported,
                                    });
                                }
                            }
                            ExportSpecifier::Default(def) => {
                                let Some(source) = src_opt.clone() else {
                                    return Err(LowerError::Syntax(
                                        "unsupported module export form".to_string(),
                                    ));
                                };
                                forwards.push(ModuleForward {
                                    source,
                                    imported: Some("default".to_string()),
                                    exported: def.exported.sym.to_string(),
                                });
                            }
                        }
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(default_decl)) => {
                    match default_decl.decl {
                        DefaultDecl::Fn(fn_expr) => {
                            let (ident, anon) = match fn_expr.ident {
                                Some(id) => (id, false),
                                None => (
                                    Ident::new_no_ctxt(default_local_name.clone(), DUMMY_SP),
                                    true,
                                ),
                            };
                            if anon {
                                initializers.push(Stmt::Expr(ExprStmt {
                                    span: DUMMY_SP,
                                    expr: Box::new(runtime_call(
                                        &runtime_name,
                                        "defaultName",
                                        vec![Expr::Ident(ident.clone())],
                                    )),
                                }));
                            }
                            let local = ident.sym.to_string();
                            body.push(Stmt::Decl(Decl::Fn(FnDecl {
                                ident,
                                declare: false,
                                function: fn_expr.function,
                            })));
                            exports.push(ModuleExport {
                                exported: "default".to_string(),
                                local,
                            });
                        }
                        DefaultDecl::Class(class_expr) => match class_expr.ident {
                            None => {
                                let local_ident =
                                    Ident::new_no_ctxt(default_local_name.clone(), DUMMY_SP);
                                body.push(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                                    span: DUMMY_SP,
                                    ctxt: Default::default(),
                                    kind: VarDeclKind::Const,
                                    declare: false,
                                    decls: vec![VarDeclarator {
                                        span: DUMMY_SP,
                                        name: Pat::Ident(local_ident.into()),
                                        init: Some(Box::new(default_expression(Expr::Class(
                                            ClassExpr {
                                                ident: None,
                                                class: class_expr.class,
                                            },
                                        )))),
                                        definite: false,
                                    }],
                                }))));
                                exports.push(ModuleExport {
                                    exported: "default".to_string(),
                                    local: default_local_name.to_string(),
                                });
                            }
                            Some(ident) => {
                                let local = ident.sym.to_string();
                                body.push(Stmt::Decl(Decl::Class(ClassDecl {
                                    ident,
                                    declare: false,
                                    class: class_expr.class,
                                })));
                                exports.push(ModuleExport {
                                    exported: "default".to_string(),
                                    local,
                                });
                            }
                        },
                        DefaultDecl::TsInterfaceDecl(_) => {
                            return Err(LowerError::Syntax(
                                "unsupported default export declaration".to_string(),
                            ));
                        }
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(default_expr)) => {
                    let local_ident = Ident::new_no_ctxt(default_local_name.clone(), DUMMY_SP);
                    body.push(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                        span: DUMMY_SP,
                        ctxt: Default::default(),
                        kind: VarDeclKind::Const,
                        declare: false,
                        decls: vec![VarDeclarator {
                            span: DUMMY_SP,
                            name: Pat::Ident(local_ident.into()),
                            init: Some(Box::new(default_expression(*default_expr.expr))),
                            definite: false,
                        }],
                    }))));
                    exports.push(ModuleExport {
                        exported: "default".to_string(),
                        local: default_local_name.to_string(),
                    });
                }
                ModuleItem::ModuleDecl(_) => {
                    return Err(LowerError::Syntax(
                        "unsupported module export form".to_string(),
                    ));
                }
                ModuleItem::Stmt(stmt) => body.push(stmt),
            }
        }

        let top_level_await = lower_top_level_await(&mut body, &runtime_name, &mut uid);

        let bindings_props: Vec<PropOrSpread> = exports
            .iter()
            .map(|binding| {
                PropOrSpread::Prop(Box::new(Prop::KeyValue(KeyValueProp {
                    key: PropName::Str(Str {
                        span: DUMMY_SP,
                        value: binding.local.as_str().into(),
                        raw: None,
                    }),
                    value: Box::new(Expr::Arrow(ArrowExpr {
                        span: DUMMY_SP,
                        ctxt: Default::default(),
                        params: Vec::new(),
                        body: Box::new(ArrowFunctionBody::Expr(Box::new(Expr::Ident(
                            Ident::new_no_ctxt(Atom::from(binding.local.as_str()), DUMMY_SP),
                        )))),
                        is_async: false,
                        is_generator: false,
                        type_params: None,
                        return_type: None,
                    })),
                })))
            })
            .collect();

        let mut generator_stmts: Vec<Stmt> =
            Vec::with_capacity(initializers.len() + body.len() + 2);
        generator_stmts.push(Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Lit(Lit::Str(Str {
                span: DUMMY_SP,
                value: "use strict".into(),
                raw: None,
            }))),
        }));
        generator_stmts.extend(initializers);
        generator_stmts.push(Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Yield(YieldExpr {
                span: DUMMY_SP,
                arg: Some(Box::new(runtime_call(
                    &runtime_name,
                    "bind",
                    vec![Expr::Object(ObjectLit {
                        span: DUMMY_SP,
                        props: bindings_props,
                    })],
                ))),
                delegate: false,
            })),
        }));
        generator_stmts.extend(body);

        let generator_expr = Expr::Fn(FnExpr {
            ident: None,
            function: Box::new(Function {
                params: Vec::new(),
                decorators: Vec::new(),
                span: DUMMY_SP,
                ctxt: Default::default(),
                body: Some(FunctionBody {
                    span: DUMMY_SP,
                    stmts: generator_stmts,
                }),
                is_generator: true,
                is_async: false,
                type_params: None,
                return_type: None,
                this_param: None,
            }),
        });

        let factory_stmt = Stmt::Decl(Decl::Fn(FnDecl {
            ident: Ident::new_no_ctxt(factory_name.clone(), DUMMY_SP),
            declare: false,
            function: Box::new(Function {
                params: vec![Param {
                    span: DUMMY_SP,
                    decorators: Vec::new(),
                    pat: Pat::Ident(Ident::new_no_ctxt(runtime_name.clone(), DUMMY_SP).into()),
                }],
                decorators: Vec::new(),
                span: DUMMY_SP,
                ctxt: Default::default(),
                body: Some(FunctionBody {
                    span: DUMMY_SP,
                    stmts: vec![Stmt::Return(ReturnStmt {
                        span: DUMMY_SP,
                        arg: Some(Box::new(Expr::Call(CallExpr {
                            span: DUMMY_SP,
                            ctxt: Default::default(),
                            callee: Callee::Expr(Box::new(generator_expr)),
                            args: Vec::new(),
                            type_args: None,
                        }))),
                    })],
                }),
                is_generator: false,
                is_async: false,
                type_params: None,
                return_type: None,
                this_param: None,
            }),
        }));

        let mut impl_program = Program::Script(Script {
            span: module.span,
            body: vec![factory_stmt],
            shebang: None,
        });

        lower_async_functions_in_place(&mut impl_program, &mut uid)?;

        let implementation = emit_program(
            &parsed.cm,
            None,
            &impl_program,
            None,
            Some((&req.filename, &req.source)),
        )?;
        let registration = emit_static_registration(&dependencies, &factory_name, &req.filename);

        Ok(LowerModuleResponse {
            shape: ModuleShape {
                imports,
                exports,
                forwards,
                stars,
                dependencies,
                runtime_name: runtime_name.to_string(),
                factory_name: factory_name.to_string(),
                top_level_await,
            },
            registration,
            implementation,
        })
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BindingKind {
    Local,
    Import,
}

fn wtf8_to_string(atom: &swc_atoms::Wtf8Atom) -> String {
    atom.to_string_lossy().into_owned()
}

fn module_export_name_to_string(name: &ModuleExportName) -> String {
    match name {
        ModuleExportName::Ident(id) => id.sym.to_string(),
        ModuleExportName::Str(s) => wtf8_to_string(&s.value),
    }
}

fn extract_attributes(with: Option<&ObjectLit>) -> BTreeMap<String, String> {
    let mut attrs = BTreeMap::new();
    let Some(obj) = with else {
        return attrs;
    };
    for prop in &obj.props {
        if let PropOrSpread::Prop(p) = prop {
            if let Prop::KeyValue(kv) = &**p {
                let key = match &kv.key {
                    PropName::Ident(id) => id.sym.to_string(),
                    PropName::Str(s) => wtf8_to_string(&s.value),
                    _ => continue,
                };
                if let Expr::Lit(Lit::Str(val)) = &*kv.value {
                    attrs.insert(key, wtf8_to_string(&val.value));
                }
            }
        }
    }
    attrs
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

fn import_binding_member(runtime_name: &Atom, local: &Atom) -> MemberExpr {
    MemberExpr {
        span: DUMMY_SP,
        obj: Box::new(runtime_call(
            runtime_name,
            "importBinding",
            vec![Expr::Lit(Lit::Str(Str {
                span: DUMMY_SP,
                value: local.as_str().into(),
                raw: None,
            }))],
        )),
        prop: MemberProp::Ident(IdentName::new(Atom::from("value"), DUMMY_SP)),
    }
}

fn import_binding_read_expr(runtime_name: &Atom, local: &Atom) -> Expr {
    Expr::Paren(ParenExpr {
        span: DUMMY_SP,
        expr: Box::new(Expr::Seq(SeqExpr {
            span: DUMMY_SP,
            exprs: vec![
                Box::new(Expr::Lit(Lit::Num(Number {
                    span: DUMMY_SP,
                    value: 0.0,
                    raw: None,
                }))),
                Box::new(Expr::Member(import_binding_member(runtime_name, local))),
            ],
        })),
    })
}

fn default_expression(expr: Expr) -> Expr {
    Expr::Member(MemberExpr {
        span: DUMMY_SP,
        obj: Box::new(Expr::Object(ObjectLit {
            span: DUMMY_SP,
            props: vec![PropOrSpread::Prop(Box::new(Prop::KeyValue(KeyValueProp {
                key: PropName::Ident(IdentName::new(Atom::from("default"), DUMMY_SP)),
                value: Box::new(expr),
            })))],
        })),
        prop: MemberProp::Ident(IdentName::new(Atom::from("default"), DUMMY_SP)),
    })
}

fn collect_pat_bindings(pat: &Pat, out: &mut Vec<String>) {
    match pat {
        Pat::Ident(bi) => out.push(bi.id.sym.to_string()),
        Pat::Array(arr) => {
            for elem in arr.elems.iter().flatten() {
                collect_pat_bindings(elem, out);
            }
        }
        Pat::Rest(rest) => collect_pat_bindings(&rest.arg, out),
        Pat::Object(obj) => {
            for prop in &obj.props {
                match prop {
                    ObjectPatProp::KeyValue(kv) => collect_pat_bindings(&kv.value, out),
                    ObjectPatProp::Assign(assign) => out.push(assign.key.id.sym.to_string()),
                    ObjectPatProp::Rest(rest) => collect_pat_bindings(&rest.arg, out),
                }
            }
        }
        Pat::Assign(assign) => collect_pat_bindings(&assign.left, out),
        Pat::Invalid(_) | Pat::Expr(_) => {}
    }
}

fn collect_outer_decl_bindings(decl: &Decl) -> Vec<String> {
    let mut names = Vec::new();
    match decl {
        Decl::Fn(f) => names.push(f.ident.sym.to_string()),
        Decl::Class(c) => names.push(c.ident.sym.to_string()),
        Decl::Var(v) => {
            for declarator in &v.decls {
                collect_pat_bindings(&declarator.name, &mut names);
            }
        }
        Decl::Using(u) => {
            for declarator in &u.decls {
                collect_pat_bindings(&declarator.name, &mut names);
            }
        }
        _ => {}
    }
    names
}

fn collect_decl_scope_bindings(decl: &Decl, scope: &mut FxHashMap<Atom, BindingKind>) {
    for name in collect_outer_decl_bindings(decl) {
        scope.insert(Atom::from(name), BindingKind::Local);
    }
}

fn collect_stmt_top_bindings(stmt: &Stmt, scope: &mut FxHashMap<Atom, BindingKind>) {
    match stmt {
        Stmt::Decl(decl) => collect_decl_scope_bindings(decl, scope),
        _ => {
            // Also collect hoisted `var` declarations within nested blocks of the
            // same function/module scope so `eval("hoistedVar")` stays allowed.
            let mut var_finder = HoistedVarFinder { scope };
            stmt.visit_with(&mut var_finder);
        }
    }
}

struct HoistedVarFinder<'a> {
    scope: &'a mut FxHashMap<Atom, BindingKind>,
}

impl Visit for HoistedVarFinder<'_> {
    fn visit_function(&mut self, _: &Function) {}
    fn visit_arrow_expr(&mut self, _: &ArrowExpr) {}
    fn visit_constructor(&mut self, _: &Constructor) {}
    fn visit_getter_prop(&mut self, _: &GetterProp) {}
    fn visit_setter_prop(&mut self, _: &SetterProp) {}
    fn visit_static_block(&mut self, _: &StaticBlock) {}

    fn visit_var_decl(&mut self, n: &VarDecl) {
        if n.kind == VarDeclKind::Var {
            let mut names = Vec::new();
            for declarator in &n.decls {
                collect_pat_bindings(&declarator.name, &mut names);
            }
            for name in names {
                self.scope.insert(Atom::from(name), BindingKind::Local);
            }
        }
    }
}

fn is_valid_js_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first == '$' || first == '_' || first.is_alphabetic()) {
        return false;
    }
    if !chars
        .all(|c| c == '$' || c == '_' || c == '\u{200C}' || c == '\u{200D}' || c.is_alphanumeric())
    {
        return false;
    }
    !matches!(
        name,
        "break"
            | "case"
            | "catch"
            | "class"
            | "const"
            | "continue"
            | "debugger"
            | "default"
            | "delete"
            | "do"
            | "else"
            | "enum"
            | "export"
            | "extends"
            | "false"
            | "finally"
            | "for"
            | "function"
            | "if"
            | "import"
            | "in"
            | "instanceof"
            | "new"
            | "null"
            | "return"
            | "super"
            | "switch"
            | "this"
            | "throw"
            | "true"
            | "try"
            | "typeof"
            | "var"
            | "void"
            | "while"
            | "with"
            | "yield"
            | "let"
            | "static"
            | "implements"
            | "interface"
            | "package"
            | "private"
            | "protected"
            | "public"
            | "await"
    )
}

struct EsmBodyRewriter<'a> {
    runtime_name: &'a Atom,
    unresolved_ctxt: SyntaxContext,
    imported_ids: &'a FxHashSet<Id>,
    scopes: Vec<FxHashMap<Atom, BindingKind>>,
    non_arrow_fn_depth: usize,
    error: Option<LowerError>,
}

impl EsmBodyRewriter<'_> {
    fn lookup_binding(&self, name: &str) -> Option<BindingKind> {
        let atom = Atom::from(name);
        for scope in self.scopes.iter().rev() {
            if let Some(kind) = scope.get(&atom) {
                return Some(*kind);
            }
        }
        None
    }

    fn is_literal_lexical_read(&self, call: &CallExpr) -> bool {
        if call.args.len() != 1 {
            return false;
        }
        let arg = &call.args[0];
        if arg.spread.is_some() {
            return false;
        }
        let text = match &*arg.expr {
            Expr::Lit(Lit::Str(s)) => Some(wtf8_to_string(&s.value)),
            Expr::Tpl(tpl) if tpl.exprs.is_empty() && tpl.quasis.len() == 1 => {
                tpl.quasis[0].cooked.as_ref().map(wtf8_to_string)
            }
            _ => None,
        };
        let Some(raw) = text else {
            return false;
        };
        let trimmed = raw.trim();
        if !is_valid_js_identifier(trimmed) {
            return false;
        }
        self.lookup_binding(trimmed) == Some(BindingKind::Local)
    }

    fn rewrite_assign_target_pat(&mut self, pat: &mut Pat) {
        match pat {
            Pat::Ident(bi) => {
                if self.imported_ids.contains(&bi.id.to_id()) {
                    let member = import_binding_member(self.runtime_name, &bi.id.sym);
                    *pat = Pat::Expr(Box::new(Expr::Member(member)));
                }
            }
            Pat::Array(arr) => {
                for elem in arr.elems.iter_mut().flatten() {
                    self.rewrite_assign_target_pat(elem);
                }
            }
            Pat::Rest(rest) => self.rewrite_assign_target_pat(&mut rest.arg),
            Pat::Assign(assign) => {
                self.rewrite_assign_target_pat(&mut assign.left);
                assign.right.visit_mut_with(self);
            }
            Pat::Object(obj) => {
                for prop in &mut obj.props {
                    match prop {
                        ObjectPatProp::KeyValue(kv) => {
                            kv.key.visit_mut_with(self);
                            self.rewrite_assign_target_pat(&mut kv.value);
                        }
                        ObjectPatProp::Rest(rest) => self.rewrite_assign_target_pat(&mut rest.arg),
                        ObjectPatProp::Assign(assign) => {
                            assign.value.visit_mut_with(self);
                            if self.imported_ids.contains(&assign.key.id.to_id()) {
                                let key_ident =
                                    IdentName::new(assign.key.id.sym.clone(), assign.key.id.span);
                                let target = Pat::Expr(Box::new(Expr::Member(
                                    import_binding_member(self.runtime_name, &assign.key.id.sym),
                                )));
                                let value = match assign.value.take() {
                                    Some(right) => Pat::Assign(AssignPat {
                                        span: assign.span,
                                        left: Box::new(target),
                                        right,
                                    }),
                                    None => target,
                                };
                                *prop = ObjectPatProp::KeyValue(KeyValuePatProp {
                                    key: PropName::Ident(key_ident),
                                    value: Box::new(value),
                                });
                            }
                        }
                    }
                }
            }
            Pat::Expr(expr) => expr.visit_mut_with(self),
            Pat::Invalid(_) => {}
        }
    }
}

impl VisitMut for EsmBodyRewriter<'_> {
    fn visit_mut_function(&mut self, n: &mut Function) {
        if self.error.is_some() {
            return;
        }
        let mut scope: FxHashMap<Atom, BindingKind> = FxHashMap::default();
        let mut param_names = Vec::new();
        for param in &n.params {
            collect_pat_bindings(&param.pat, &mut param_names);
        }
        for name in param_names {
            scope.insert(Atom::from(name), BindingKind::Local);
        }
        if let Some(body) = &n.body {
            for stmt in &body.stmts {
                collect_stmt_top_bindings(stmt, &mut scope);
            }
        }
        self.scopes.push(scope);
        self.non_arrow_fn_depth += 1;
        n.params.visit_mut_with(self);
        n.decorators.visit_mut_with(self);
        if let Some(body) = &mut n.body {
            for stmt in &mut body.stmts {
                stmt.visit_mut_with(self);
            }
        }
        self.non_arrow_fn_depth -= 1;
        self.scopes.pop();
    }

    fn visit_mut_fn_expr(&mut self, n: &mut FnExpr) {
        if self.error.is_some() {
            return;
        }
        if let Some(id) = &n.ident {
            let mut scope = FxHashMap::default();
            scope.insert(id.sym.clone(), BindingKind::Local);
            self.scopes.push(scope);
            n.function.visit_mut_with(self);
            self.scopes.pop();
        } else {
            n.function.visit_mut_with(self);
        }
    }

    fn visit_mut_arrow_expr(&mut self, n: &mut ArrowExpr) {
        if self.error.is_some() {
            return;
        }
        let mut scope: FxHashMap<Atom, BindingKind> = FxHashMap::default();
        let mut param_names = Vec::new();
        for param in &n.params {
            collect_pat_bindings(param, &mut param_names);
        }
        for name in param_names {
            scope.insert(Atom::from(name), BindingKind::Local);
        }
        if let ArrowFunctionBody::FunctionBody(body) = &*n.body {
            for stmt in &body.stmts {
                collect_stmt_top_bindings(stmt, &mut scope);
            }
        }
        self.scopes.push(scope);
        n.params.visit_mut_with(self);
        match &mut *n.body {
            ArrowFunctionBody::FunctionBody(body) => {
                for stmt in &mut body.stmts {
                    stmt.visit_mut_with(self);
                }
            }
            ArrowFunctionBody::Expr(expr) => expr.visit_mut_with(self),
        }
        self.scopes.pop();
    }

    fn visit_mut_constructor(&mut self, n: &mut Constructor) {
        if self.error.is_some() {
            return;
        }
        let mut scope: FxHashMap<Atom, BindingKind> = FxHashMap::default();
        let mut param_names = Vec::new();
        for param in &n.params {
            if let ParamOrTsParamProp::Param(p) = param {
                collect_pat_bindings(&p.pat, &mut param_names);
            }
        }
        for name in param_names {
            scope.insert(Atom::from(name), BindingKind::Local);
        }
        if let Some(body) = &n.body {
            for stmt in &body.stmts {
                collect_stmt_top_bindings(stmt, &mut scope);
            }
        }
        self.scopes.push(scope);
        self.non_arrow_fn_depth += 1;
        n.params.visit_mut_with(self);
        if let Some(body) = &mut n.body {
            for stmt in &mut body.stmts {
                stmt.visit_mut_with(self);
            }
        }
        self.non_arrow_fn_depth -= 1;
        self.scopes.pop();
    }

    fn visit_mut_block_stmt(&mut self, n: &mut BlockStmt) {
        if self.error.is_some() {
            return;
        }
        let mut scope: FxHashMap<Atom, BindingKind> = FxHashMap::default();
        for stmt in &n.stmts {
            if let Stmt::Decl(decl) = stmt {
                collect_decl_scope_bindings(decl, &mut scope);
            }
        }
        self.scopes.push(scope);
        for stmt in &mut n.stmts {
            stmt.visit_mut_with(self);
        }
        self.scopes.pop();
    }

    fn visit_mut_catch_clause(&mut self, n: &mut CatchClause) {
        if self.error.is_some() {
            return;
        }
        let mut scope: FxHashMap<Atom, BindingKind> = FxHashMap::default();
        if let Some(param) = &n.param {
            let mut names = Vec::new();
            collect_pat_bindings(param, &mut names);
            for name in names {
                scope.insert(Atom::from(name), BindingKind::Local);
            }
        }
        self.scopes.push(scope);
        n.param.visit_mut_with(self);
        n.body.visit_mut_with(self);
        self.scopes.pop();
    }

    fn visit_mut_for_in_stmt(&mut self, n: &mut ForInStmt) {
        if self.error.is_some() {
            return;
        }
        if let ForHead::Pat(pat) = &mut n.left {
            self.rewrite_assign_target_pat(pat);
        } else {
            n.left.visit_mut_with(self);
        }
        n.right.visit_mut_with(self);
        n.body.visit_mut_with(self);
    }

    fn visit_mut_for_of_stmt(&mut self, n: &mut ForOfStmt) {
        if self.error.is_some() {
            return;
        }
        if let ForHead::Pat(pat) = &mut n.left {
            self.rewrite_assign_target_pat(pat);
        } else {
            n.left.visit_mut_with(self);
        }
        n.right.visit_mut_with(self);
        n.body.visit_mut_with(self);
    }

    fn visit_mut_prop(&mut self, n: &mut Prop) {
        if self.error.is_some() {
            return;
        }
        if let Prop::Shorthand(ident) = n {
            if self.imported_ids.contains(&ident.to_id()) {
                let key = PropName::Ident(IdentName::new(ident.sym.clone(), ident.span));
                let value = import_binding_read_expr(self.runtime_name, &ident.sym);
                *n = Prop::KeyValue(KeyValueProp {
                    key,
                    value: Box::new(value),
                });
                return;
            }
            if ident.sym == "arguments"
                && ident.ctxt == self.unresolved_ctxt
                && self.non_arrow_fn_depth == 0
            {
                let key = PropName::Ident(IdentName::new(ident.sym.clone(), ident.span));
                let value = runtime_call(
                    self.runtime_name,
                    "globalRead",
                    vec![Expr::Lit(Lit::Str(Str {
                        span: DUMMY_SP,
                        value: "arguments".into(),
                        raw: None,
                    }))],
                );
                *n = Prop::KeyValue(KeyValueProp {
                    key,
                    value: Box::new(value),
                });
                return;
            }
        }
        n.visit_mut_children_with(self);
    }

    fn visit_mut_assign_expr(&mut self, n: &mut AssignExpr) {
        if self.error.is_some() {
            return;
        }
        match &mut n.left {
            AssignTarget::Simple(SimpleAssignTarget::Ident(bi)) => {
                if self.imported_ids.contains(&bi.id.to_id()) {
                    let member = import_binding_member(self.runtime_name, &bi.id.sym);
                    n.left = AssignTarget::Simple(SimpleAssignTarget::Member(member));
                }
            }
            AssignTarget::Simple(simple) => simple.visit_mut_with(self),
            AssignTarget::Pat(AssignTargetPat::Array(arr)) => {
                for elem in arr.elems.iter_mut().flatten() {
                    self.rewrite_assign_target_pat(elem);
                }
            }
            AssignTarget::Pat(AssignTargetPat::Object(obj)) => {
                let mut pat = Pat::Object(std::mem::replace(
                    obj,
                    ObjectPat {
                        span: DUMMY_SP,
                        props: Vec::new(),
                        optional: false,
                        type_ann: None,
                    },
                ));
                self.rewrite_assign_target_pat(&mut pat);
                if let Pat::Object(updated) = pat {
                    *obj = updated;
                }
            }
            AssignTarget::Pat(AssignTargetPat::Invalid(_)) => {}
        }
        n.right.visit_mut_with(self);
    }

    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        if self.error.is_some() {
            return;
        }
        match expr {
            Expr::Update(update) => {
                if let Expr::Ident(ident) = &*update.arg {
                    if self.imported_ids.contains(&ident.to_id()) {
                        *update.arg =
                            Expr::Member(import_binding_member(self.runtime_name, &ident.sym));
                        return;
                    }
                }
                update.arg.visit_mut_with(self);
                return;
            }
            Expr::Unary(unary) if unary.op == UnaryOp::TypeOf => {
                if let Expr::Ident(ident) = &*unary.arg {
                    if ident.sym == "arguments"
                        && ident.ctxt == self.unresolved_ctxt
                        && self.non_arrow_fn_depth == 0
                    {
                        *expr = runtime_call(
                            self.runtime_name,
                            "globalTypeof",
                            vec![Expr::Lit(Lit::Str(Str {
                                span: DUMMY_SP,
                                value: "arguments".into(),
                                raw: None,
                            }))],
                        );
                        return;
                    }
                }
            }
            Expr::Call(call) => {
                if matches!(call.callee, Callee::Import(_)) {
                    if call.args.is_empty()
                        || call.args.len() > 2
                        || call.args.iter().any(|a| a.spread.is_some())
                    {
                        self.error =
                            Some(LowerError::Syntax("Invalid import expression".to_string()));
                        return;
                    }
                    call.args.visit_mut_with(self);
                    let args: Vec<Expr> = std::mem::take(&mut call.args)
                        .into_iter()
                        .map(|a| *a.expr)
                        .collect();
                    *expr = runtime_call(self.runtime_name, "dynamicImport", args);
                    return;
                }
                if let Callee::Expr(callee_expr) = &call.callee {
                    if let Expr::Ident(ident) = &**callee_expr {
                        if ident.sym == "eval"
                            && ident.ctxt == self.unresolved_ctxt
                            && !self.is_literal_lexical_read(call)
                        {
                            self.error = Some(LowerError::Syntax(
                                "direct lexical eval is not supported by assisted modules"
                                    .to_string(),
                            ));
                            return;
                        }
                    }
                }
            }
            Expr::MetaProp(meta) if meta.kind == MetaPropKind::ImportMeta => {
                *expr = Expr::Member(MemberExpr {
                    span: meta.span,
                    obj: Box::new(Expr::Ident(Ident::new_no_ctxt(
                        self.runtime_name.clone(),
                        DUMMY_SP,
                    ))),
                    prop: MemberProp::Ident(IdentName::new(Atom::from("meta"), DUMMY_SP)),
                });
                return;
            }
            Expr::Ident(ident) => {
                if self.imported_ids.contains(&ident.to_id()) {
                    *expr = import_binding_read_expr(self.runtime_name, &ident.sym);
                    return;
                }
                if ident.sym == "arguments"
                    && ident.ctxt == self.unresolved_ctxt
                    && self.non_arrow_fn_depth == 0
                {
                    *expr = runtime_call(
                        self.runtime_name,
                        "globalRead",
                        vec![Expr::Lit(Lit::Str(Str {
                            span: DUMMY_SP,
                            value: "arguments".into(),
                            raw: None,
                        }))],
                    );
                    return;
                }
                return;
            }
            _ => {}
        }
        expr.visit_mut_children_with(self);
    }
}
