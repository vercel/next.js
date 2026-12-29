import { ReactNode } from 'react';

declare const code: {
    readonly 'ja-JP': RegExp;
    readonly 'ko-KR': RegExp;
    readonly 'zh-CN': RegExp;
    readonly 'zh-TW': RegExp;
    readonly 'zh-HK': RegExp;
    readonly 'th-TH': RegExp;
    readonly 'bn-IN': RegExp;
    readonly 'ar-AR': RegExp;
    readonly 'ta-IN': RegExp;
    readonly 'ml-IN': RegExp;
    readonly 'he-IL': RegExp;
    readonly 'te-IN': RegExp;
    readonly devanagari: RegExp;
    readonly kannada: RegExp;
};
type Locale = keyof typeof code;

/**
 * This class handles everything related to fonts.
 */

type Weight = 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900;
type FontStyle = 'normal' | 'italic';
interface FontOptions {
    data: Buffer | ArrayBuffer;
    name: string;
    weight?: Weight;
    style?: FontStyle;
    lang?: string;
}

declare type Style = {
    [key: string]: string[] | string | number | boolean | Style;
};
declare type NotImplemented = (...args: any) => unknown;
declare type AddedUtilities = Record<string, Style | string>;
declare type PluginFunction = (obj: {
    addUtilities(utilities: AddedUtilities): unknown;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    addComponents: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    addBase: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    addVariant: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    e: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    prefix: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    theme: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    variants: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    config: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    corePlugins: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    matchUtilities: NotImplemented;
    /**
     * @deprecated not supported in @jaredh159/twrn
     */
    postcss: unknown;
}) => unknown;

declare type TwFontSize = string | [string, string] | [string, {
    lineHeight?: string;
    letterSpacing?: string;
}];
declare type TwScreen = string | {
    max?: string;
    min?: string;
};
declare type TwColors<K extends keyof any = string, V = string> = {
    [key: string]: V | TwColors<K, V>;
};
interface TwTheme {
    fontSize?: Record<string, TwFontSize>;
    lineHeight?: Record<string, string>;
    spacing?: Record<string, string>;
    padding?: Record<string, string>;
    margin?: Record<string, string>;
    inset?: Record<string, string>;
    height?: Record<string, string>;
    width?: Record<string, string>;
    maxWidth?: Record<string, string>;
    maxHeight?: Record<string, string>;
    minWidth?: Record<string, string>;
    minHeight?: Record<string, string>;
    letterSpacing?: Record<string, string>;
    borderWidth?: Record<string, string>;
    borderRadius?: Record<string, string>;
    screens?: Record<string, TwScreen>;
    opacity?: Record<string, number | string>;
    flex?: Record<string, string>;
    flexGrow?: Record<string, number | string>;
    flexShrink?: Record<string, number | string>;
    fontWeight?: Record<string, number | string>;
    fontFamily?: Record<string, string | string[]>;
    zIndex?: Record<string, number | string>;
    colors?: TwColors;
    backgroundColor?: TwColors;
    borderColor?: TwColors;
    textColor?: TwColors;
    extend?: Omit<TwTheme, 'extend'>;
}
interface TwConfig {
    theme?: TwTheme;
    plugins?: Array<{
        handler: PluginFunction;
    }>;
}

/**
 * Restores layout behaviors of earlier versions of Satori, for code written
 * against them, e.g. Satori 0.29 with Yoga. Each option defaults to the
 * current behavior, and its first value is the earlier one.
 *
 * These options exist to ease upgrades, and may be removed from future versions
 * of Satori without notice.
 */
interface LegacyCompatibilityOptions {
    /**
     * - `'flex'`: elements are flex containers (with `flexDirection: row`)
     *   unless they set another `display`, and `display: block` and
     *   `display: -webkit-box` are laid out as `flex`. The top-level element is
     *   an item of a wrapping flex row aligned to `flex-start`, so it's sized to
     *   its content unless it sets a size. Elements get the presets of Satori
     *   0.29: `em` margins of headings and paragraphs are of the font size of
     *   the parent, and `<html>`, `<body>`, form controls, `<dialog>` and the
     *   `hidden` attribute have no default styles. Pseudo-elements like
     *   `::before` keep the default `display` of browsers.
     * - `'browser'`: elements have the default `display` of browsers, e.g.
     *   `block` for `<div>` and `inline` for `<span>`, and inline content is laid
     *   out in lines. The top-level element is laid out in a block container,
     *   so it fills the width of the image.
     *
     * Changed in Satori 0.38.1
     * ([#847](https://github.com/vercel/satori/pull/847)). The `em` margins of
     * presets changed in 0.37.0
     * ([#842](https://github.com/vercel/satori/pull/842)), and `<html>` and
     * `<body>` got their default styles in 0.55.4
     * ([#898](https://github.com/vercel/satori/pull/898)).
     *
     * Defaults to `'browser'`.
     */
    display?: 'flex' | 'browser';
    /**
     * The initial value of `boxSizing`, which also applies to the sizes of
     * images.
     *
     * Changed from `'border-box'` to `'content-box'`, the CSS initial value, in
     * Satori 0.42.0 ([#855](https://github.com/vercel/satori/pull/855)).
     *
     * Defaults to `'content-box'`.
     */
    boxSizing?: 'border-box' | 'content-box';
    /**
     * The initial value of `position`.
     *
     * With `'relative'`, every element is positioned: absolutely positioned
     * elements are placed in their parent and clipped by its `overflow`,
     * insets apply to every element, and elements are painted in document
     * order, with `zIndex` applying to all of them.
     *
     * Changed from `'relative'` to `'static'`, the CSS initial value, in Satori
     * 0.42.0 ([#855](https://github.com/vercel/satori/pull/855)). Static
     * elements were first painted below positioned ones in 0.36.0
     * ([#840](https://github.com/vercel/satori/pull/840)).
     *
     * Defaults to `'static'`.
     */
    position?: 'relative' | 'static';
    /**
     * The initial value of `borderStyle`. With `'solid'`, a border with a width
     * or a color but no style is drawn and takes up space.
     *
     * Changed from `'solid'` to `'none'`, the CSS initial value, in Satori
     * 0.42.0 ([#855](https://github.com/vercel/satori/pull/855)).
     *
     * Defaults to `'none'`.
     */
    borderStyle?: 'solid' | 'none';
    /**
     * The initial value of `flexShrink`. With `0`, flex items keep their size
     * when they overflow their container.
     *
     * Changed from `0` to `1`, the CSS initial value, when Yoga was replaced by
     * Taffy in Satori 0.37.0
     * ([#841](https://github.com/vercel/satori/pull/841)).
     *
     * Defaults to `1`.
     */
    flexShrink?: 0 | 1;
    /**
     * What `minWidth: auto` and `minHeight: auto`, their initial values, mean
     * for flex items. With `0`, flex items can shrink below the size of their
     * content, like in Yoga. With `'auto'`, they don't shrink below their
     * min-content size, like in browsers.
     *
     * Changed when Yoga was replaced by Taffy in Satori 0.37.0
     * ([#841](https://github.com/vercel/satori/pull/841)).
     *
     * Defaults to `'auto'`.
     */
    minSize?: 0 | 'auto';
    /**
     * The initial value of `alignContent`. With `'flex-start'`, the lines of a
     * wrapping flex container are packed at its start, instead of stretching to
     * fill it.
     *
     * Changed from `'flex-start'` to `'normal'`, the CSS initial value, in
     * Satori 0.38.0 ([#846](https://github.com/vercel/satori/pull/846)).
     *
     * Defaults to `'normal'`.
     */
    alignContent?: 'flex-start' | 'normal';
    /**
     * The size of inline `<svg>` elements without `width` and `height`
     * attributes or sizes in their style.
     *
     * - `'viewBox'`: as large as the width and height of their `viewBox`, e.g.
     *   24px for `viewBox="0 0 24 24"`. A size in their style replaces that
     *   size only. Without a `viewBox`, they're sized like with `'browser'`.
     * - `'browser'`: as wide as their container, with the aspect ratio of their
     *   `viewBox`, or 300 by 150 without one.
     *
     * Changed in Satori 0.62.0
     * ([#942](https://github.com/vercel/satori/pull/942)).
     *
     * Defaults to `'browser'`.
     */
    svgSize?: 'viewBox' | 'browser';
    /**
     * How the `viewBox` of inline `<svg>` elements fits their box.
     *
     * - `'stretch'`: it's stretched to the box, like
     *   `preserveAspectRatio="none"`, whatever the element's
     *   `preserveAspectRatio`.
     * - `'preserve'`: it's fitted by the element's `preserveAspectRatio`, which
     *   centers it by default, like in browsers.
     *
     * Changed in Satori 0.61.0
     * ([#940](https://github.com/vercel/satori/pull/940)).
     *
     * Defaults to `'preserve'`.
     */
    svgAspectRatio?: 'stretch' | 'preserve';
}

/**
 * This module is used to calculate the layout of the current sub-tree.
 */

interface SatoriNode {
    left: number;
    top: number;
    width: number;
    height: number;
    type: string;
    key?: string | number;
    props: Record<string, any>;
    textContent?: string;
}

type SatoriOptions = ({
    width: number;
    height: number;
} | {
    width: number;
} | {
    height: number;
}) & {
    fonts: FontOptions[];
    embedFont?: boolean;
    debug?: boolean;
    graphemeImages?: Record<string, string>;
    loadAdditionalAsset?: (languageCode: string, segment: string) => Promise<string | Array<FontOptions>>;
    tailwindConfig?: TwConfig;
    onNodeDetected?: (node: SatoriNode) => void;
    /**
     * Called with the error of each invalid or unsupported style declaration,
     * which is then ignored instead of failing the render.
     */
    onStyleError?: (error: Error) => void;
    /**
     * Converts colors that SVG renderers may not support, like `oklch()`,
     * `lab()` and `color-mix()`, to `rgb()` and `rgba()`. Set it to `false` to
     * keep them as they are written. Defaults to `true`.
     */
    convertColors?: boolean;
    /**
     * The device pixel ratio of the image. The layout is computed at 1/64 px,
     * and the edges of boxes and the baselines of text are drawn at multiples
     * of `1 / pointScaleFactor` px, like in browsers. `0` neither rounds the
     * layout nor snaps what is drawn. Defaults to `1`.
     */
    pointScaleFactor?: number;
    /**
     * Restores layout behaviors of earlier versions of Satori, for code written
     * against them. See {@link LegacyCompatibilityOptions}.
     */
    legacyCompatibility?: LegacyCompatibilityOptions;
};

declare const satori: (element: ReactNode, options: SatoriOptions) => Promise<string>;

/**
 * Loads the layout engine from a WebAssembly module provided by the user, for
 * `satori/standalone`.
 */

type InitInput = string | Request | URL | Response | BufferSource | Buffer | WebAssembly.Module | Promise<Response | BufferSource | Buffer | WebAssembly.Module>;

/**
 * Initializes `satori/standalone` with the `layout.wasm` module. The default
 * build bundles it.
 */
declare function init(input: InitInput): Promise<void>;

export { FontOptions as F, Locale as L, SatoriOptions as S, Weight as W, FontStyle as a, SatoriNode as b, LegacyCompatibilityOptions as c, init as i, satori as s };
