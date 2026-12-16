const cfg = {
    dynamic: 'force-dynamic',
    revalidate: 1,
    fetchCache: 'auto'
};
export const { dynamic } = cfg;
export const { x: revalidate } = cfg;
export const [maxDuration] = [
    10
];
export const { fetchCache, runtime } = cfg;
export const { foo } = cfg;
export default function Page() {
    return <p>Hello</p>;
}
