import { heavy } from 'heavy-library';
export const $$worker_0 = async (input)=>{
    return heavy(input, options);
};
export const $$worker_1 = async function(n) {
    return n === 0 ? 0 : 1 + await recurse(n - 1);
};
const options = {
    depth: 3
};
async function recurse(...args) {
    return $$worker_1(...args);
}
