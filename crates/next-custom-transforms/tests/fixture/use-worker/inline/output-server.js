'use client';
import { useState } from 'react';
import { heavy } from 'heavy-library';
import { format } from './format';
import './styles.css';
const cache = new Map();
function lookup(key) {
    return cache.get(key) ?? heavy(key);
}
export function unrelated() {
    return format('unrelated');
}
export default function Component({ rate, label }) {
    const [result, setResult] = useState(null);
    async function convert(amount, { precision } = {}) {
        const total = lookup(amount) * rate;
        return total.toFixed(precision);
    }
    const describe = async (value)=>{
        return `${label}: ${value}`;
    };
    const factorial = async function(n) {
        return n <= 1 ? 1 : n * await factorial(n - 1) * rate;
    };
    return <button onClick={async ()=>setResult(await describe(await convert(1)))}>
      {format(result)}
    </button>;
}
export async function outer(scale) {
    // Everything in here already runs in the worker.
    const inner = async (value)=>{
        return value * scale;
    };
    const helpers = {
        async double (value) {
            return inner(value) * 2;
        }
    };
    return helpers.double(lookup(scale));
}
