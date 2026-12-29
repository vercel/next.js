import { ReactElement } from 'react';
import { GetRasterizer, ImageResponseOptions } from './types.js';
export { Rasterizer, RasterizerOptions } from './types.js';
export { LegacyCompatibilityOptions } from "next/dist/compiled/@vercel/og/satori";
import 'http';

/**
 * The built-in `@resvg/resvg-wasm` rasterizer. This is already the default on
 * edge runtimes, but is exported for parity with the Node.js entry point,
 * where `sharp` is preferred when installed.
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
type EdgeImageResponse = typeof ImageResponse;

export { EdgeImageResponse, GetRasterizer, ImageResponse, ImageResponseOptions, getResvgRasterizer };
