/** Every code a diagnostic can carry. Tools match on them, so a code never changes its meaning; docs/SPEC.md section 7 explains them. */
export const DIAGNOSTIC_CODES = [
  "parse-error",
  "unknown-name", "unknown-function", "unknown-field", "unknown-method", "unknown-variant", "unknown-struct", "unknown-type", "unknown-trait", "unknown-macro", "unknown-edition", "ambiguous-variant", "duplicate-definition",
  "type-mismatch", "return-type", "branch-type", "cond-type", "operand-type", "arity", "index-type", "invalid-cast", "deref", "not-callable", "not-iterable", "try-type", "await-non-future", "break-value", "builtin-value", "if-without-else", "uninitialised", "format", "assert-type", "prove-type", "contract-type", "ghost-type",
  "type-unknown", "type-arguments", "trait-bound", "trait-signature", "missing-field", "missing-trait-method", "literal-range", "integer-width", "too-many-types", "unsupported",
  "non-exhaustive", "unreachable-arm", "empty-match", "pattern-type", "constant-pattern", "refutable-pattern", "let-else",
  "assign-immutable", "assign-const", "const-expr", "assign-ref-self", "assign-shared-ref", "assign-target", "use-after-move", "borrow-immutable", "double-mut-borrow", "use-while-borrowed", "mut-ref-unsupported", "break-outside", "continue-outside",
  "missing-effect", "tainted-sink", "secret-print", "unused-variable",
];
