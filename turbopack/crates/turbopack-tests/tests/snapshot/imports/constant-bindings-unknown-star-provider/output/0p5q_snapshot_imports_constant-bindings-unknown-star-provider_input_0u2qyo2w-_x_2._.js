(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["output/0p5q_snapshot_imports_constant-bindings-unknown-star-provider_input_0u2qyo2w-_x_2._.js",(()=>{"use strict";return["[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/constant-bindings-unknown-star-provider/input/barrel.js [test] (ecmascript)",((__turbopack_context__) => {


// The first `export *` that exports a name wins, and nothing says whether `./cjs.js` exports `x`.
var __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$cjs$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/constant-bindings-unknown-star-provider/input/cjs.js [test] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$esm$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/constant-bindings-unknown-star-provider/input/esm.js [test] (ecmascript)");
;
;
__turbopack_context__.s([
    "x",
    ()=>__TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$esm$2e$js__$5b$test$5d$__$28$ecmascript$29$__["x"]
], undefined, true);
__turbopack_context__.j(__TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$cjs$2e$js__$5b$test$5d$__$28$ecmascript$29$__);
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/constant-bindings-unknown-star-provider/input/esm.js [test] (ecmascript)",((__turbopack_context__) => {


const x = 'esm';
__turbopack_context__.s([
    "x",
    0,
    x
]);
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/constant-bindings-unknown-star-provider/input/index.js [test] (ecmascript)",((__turbopack_context__) => {


// `barrel.x` is not captured: the `export *` of a module that doesn't describe its exports
// might be the one providing it. `esm.x` is a known constant and is captured.
var __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$barrel$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/constant-bindings-unknown-star-provider/input/barrel.js [test] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$esm$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/constant-bindings-unknown-star-provider/input/esm.js [test] (ecmascript)");
const __TURBOPACK__imported__binding__x__from__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$esm$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$esm$2e$js__$5b$test$5d$__$28$ecmascript$29$__["x"];
;
;
console.log(__TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$barrel$2e$js__$5b$test$5d$__$28$ecmascript$29$__["x"], __TURBOPACK__imported__binding__x__from__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$constant$2d$bindings$2d$unknown$2d$star$2d$provider$2f$input$2f$esm$2e$js__$5b$test$5d$__$28$ecmascript$29$__);
__turbopack_context__.s([]);
})]})(),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/constant-bindings-unknown-star-provider/input/cjs.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// A CommonJS module: its exports are not described statically.
exports.x = 'cjs';
})]);

//# sourceMappingURL=0p5q_snapshot_imports_constant-bindings-unknown-star-provider_input_0u2qyo2w-_x_2._.js.map