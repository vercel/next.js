(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// `a` and `b` load each other with `import()`, but are entered through different async parents
// (`p` and `q`), so neither of them is loaded on every path to the other. With the `single` async
// chunking mode and content-hashed chunk paths, the async loaders of `a` and `b` end up in each
// other's chunks, which must not make their chunk paths depend on each other.
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/p.js [test] (ecmascript, async loader)").then(({ p })=>p());
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/q.js [test] (ecmascript, async loader)").then(({ q })=>q());
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/p.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/2e29f0ahe8tf0.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/p.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/q.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/44p-ul5egzez0.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/q.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=0p3a1-vi56v9w.js.map