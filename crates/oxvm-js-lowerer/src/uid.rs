use rustc_hash::FxHashSet;
use swc_atoms::Atom;
use swc_common::DUMMY_SP;
use swc_ecma_ast::{Ident, IdentName};
use swc_ecma_visit::{Visit, VisitWith};

/// Collects every identifier name appearing anywhere in an AST and allocates
/// collision-free `_<base>`, `_<base>2`, `_<base>3` identifiers matching
/// Babel's `scope.generateUidIdentifier`.
#[derive(Debug, Default)]
pub struct UidAllocator {
    used: FxHashSet<Atom>,
}

impl UidAllocator {
    pub fn from_ast<N: VisitWith<Self>>(node: &N) -> Self {
        let mut alloc = Self::default();
        node.visit_with(&mut alloc);
        alloc
    }

    pub fn reserve(&mut self, name: &str) {
        self.used.insert(Atom::from(name));
    }

    pub fn next_name(&mut self, base: &str) -> Atom {
        let prefix = base.trim_start_matches('_');
        let first = Atom::from(format!("_{prefix}"));
        if self.used.insert(first.clone()) {
            return first;
        }
        let mut suffix = 2u32;
        loop {
            let candidate = Atom::from(format!("_{prefix}{suffix}"));
            if self.used.insert(candidate.clone()) {
                return candidate;
            }
            suffix = suffix.saturating_add(1);
        }
    }

    pub fn next_ident(&mut self, base: &str) -> Ident {
        Ident::new_no_ctxt(self.next_name(base), DUMMY_SP)
    }
}

impl Visit for UidAllocator {
    fn visit_ident(&mut self, n: &Ident) {
        self.used.insert(n.sym.clone());
    }

    fn visit_ident_name(&mut self, n: &IdentName) {
        self.used.insert(n.sym.clone());
    }
}
