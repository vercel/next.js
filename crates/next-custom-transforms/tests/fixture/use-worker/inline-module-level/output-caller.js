import { light } from 'light-library';
import { createWorkerProxy as createWorkerProxy } from "next/dist/client/use-worker/proxy";
const $$worker_proxy = /*#__PURE__*/ createWorkerProxy(()=>new Worker(new URL("./input.js?__next_use_worker_entry__", import.meta.url)));
const $$worker_0 = /*#__PURE__*/ $$worker_proxy("$$worker_0");
const $$worker_1 = /*#__PURE__*/ $$worker_proxy("$$worker_1");
export const compute = async (...args)=>{
    return $$worker_0(...args);
};
export async function recurse(...args) {
    return $$worker_1(...args);
}
export function callCompute() {
    return compute(light());
}
const $$worker_hot = import.meta.webpackHot || import.meta.turbopackHot;
if ($$worker_hot) $$worker_hot.dispose(()=>$$worker_proxy.terminate(), "content-hash");
