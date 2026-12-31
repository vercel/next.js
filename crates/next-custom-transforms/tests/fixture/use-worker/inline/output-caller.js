'use client';
import { useState } from 'react';
import { format } from './format';
import './styles.css';
import { createWorkerProxy as createWorkerProxy } from "next/dist/client/use-worker/proxy";
const $$worker_proxy = /*#__PURE__*/ createWorkerProxy(()=>new Worker(new URL("./input.js?__next_use_worker_entry__", import.meta.url)));
const $$worker_0 = /*#__PURE__*/ $$worker_proxy("$$worker_0");
const $$worker_1 = /*#__PURE__*/ $$worker_proxy("$$worker_1");
const $$worker_2 = /*#__PURE__*/ $$worker_proxy("$$worker_2");
const $$worker_3 = /*#__PURE__*/ $$worker_proxy("$$worker_3");
export function unrelated() {
    return format('unrelated');
}
export default function Component({ rate, label }) {
    const [result, setResult] = useState(null);
    async function convert(...args) {
        return $$worker_0(rate, ...args);
    }
    const describe = async (...args)=>{
        return $$worker_1(label, ...args);
    };
    const factorial = async function(...args) {
        return $$worker_2(rate, ...args);
    };
    return <button onClick={async ()=>setResult(await describe(await convert(1)))}>
      {format(result)}
    </button>;
}
export async function outer(...args) {
    return $$worker_3(...args);
}
const $$worker_hot = import.meta.webpackHot || import.meta.turbopackHot;
if ($$worker_hot) $$worker_hot.dispose(()=>$$worker_proxy.terminate(), "content-hash");
