import { registerServerReference } from "private-next-rsc-server-reference";
import { cache as $$cache__ } from "private-next-rsc-cache-wrapper";
import { cache as $$reactCache__ } from "react";
const $$RSC_SERVER_CACHE_0_INNER = async function my_fn() {
    return 'data';
};
export var $$RSC_SERVER_CACHE_0 = /*#__PURE__*/ Object["defineProperty"](/*#__PURE__*/ registerServerReference(/*#__PURE__*/ $$reactCache__(function my_fn() {
    return $$cache__("default", "803128060c414d59f8552e4788b846c0d2b7f74743", 0, $$RSC_SERVER_CACHE_0_INNER, []);
}), "803128060c414d59f8552e4788b846c0d2b7f74743", null), "name", {
    value: "my_fn"
});
__turbopack_emit__(null, {
    namespace: process.env.NEXT_RUNTIME === 'nodejs' ? 'next/server-actions/rsc-nodejs' : 'next/server-actions/rsc-edge',
    data: "803128060c414d59f8552e4788b846c0d2b7f74743\0$$RSC_SERVER_CACHE_0\0/app/item.js"
});
export const my_fn = $$RSC_SERVER_CACHE_0;
