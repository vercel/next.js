import { heavy } from 'heavy-library';
export const $$worker_0 = async function(rate, amount, { precision } = {}) {
    const total = lookup(amount) * rate;
    return total.toFixed(precision);
};
export const $$worker_1 = async (label, value)=>{
    return `${label}: ${value}`;
};
export const $$worker_2 = async function(rate, n) {
    const factorial = (...args)=>{
        return $$worker_2(rate, ...args);
    };
    return n <= 1 ? 1 : n * await factorial(n - 1) * rate;
};
export const $$worker_3 = async function(scale) {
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
};
const cache = new Map();
function lookup(key) {
    return cache.get(key) ?? heavy(key);
}
