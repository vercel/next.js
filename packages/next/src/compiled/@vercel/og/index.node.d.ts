import { ReactElement } from 'react';
import { GetRasterizer, ImageResponseOptions, ImageResponseNodeOptions } from './types.js';
export { Rasterizer, RasterizerOptions } from './types.js';
export { LegacyCompatibilityOptions } from "next/dist/compiled/@vercel/og/satori";
import { Readable } from 'stream';
import 'http';

/**
 * The built-in `@resvg/resvg-wasm` rasterizer. Pass this as the `rasterizer`
 * option to always use resvg, even when `sharp` is installed.
 *
 * @example
 * ```js
 * new ImageResponse(<div>Hello</div>, { rasterizer: getResvgRasterizer })
 * ```
 */
declare const getResvgRasterizer: GetRasterizer;
declare class ImageResponse extends Response {
    constructor(element: ReactElement, options?: ImageResponseOptions);
}
/**
 * Creates a pipeable stream of the rendered image in a lambda function.
 * All parameters are the same as `ImageResponse`.
 * @example
 * ```js
 * import { unstable_createNodejsStream } from '@vercel/og'
 *
 * export default async (req, res) => {
 *   const stream = await unstable_createNodejsStream(<div>Hello World</div>, { ... })
 *   res.setHeader('Content-Type', 'image/png')
 *   res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
 *   res.statusCode = 200
 *   res.statusMessage = 'OK'
 *   stream.pipe(res)
 * }
 * ```
 */
declare function unstable_createNodejsStream(element: ReactElement, options?: Omit<ImageResponseNodeOptions, 'status' | 'statusText' | 'headers'>): Promise<Readable>;
type NodeImageResponse = typeof ImageResponse;

export { GetRasterizer, ImageResponse, ImageResponseOptions, NodeImageResponse, getResvgRasterizer, unstable_createNodejsStream };
