Sources for the narrowing tests in `tests/test_code_resolve.py` and `typescript/test/codeResolve.test.ts`, and
for the conformance case that compares the graphs both SDKs build from them: isinstance and instanceof guards,
early exits and asserts, a reassignment in a loop the guard encloses, a compiled import with a pure fallback,
imports guarded by TYPE_CHECKING, base declarations over overrides, and an attribute that holds a function.
Nothing here is run or built.
