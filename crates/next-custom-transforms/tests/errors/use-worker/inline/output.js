export function Component() {
    function notAsync() {}
    const arrow = ()=>{};
    const object = {
        async method () {}
    };
    return [
        notAsync,
        arrow,
        object
    ];
}
