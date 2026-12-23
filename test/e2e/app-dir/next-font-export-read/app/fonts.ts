import localFont from 'next/font/local'

// The next/font transform turns `font` into an imported binding that this module exports. The
// layout and page only import the exports that read it, so the `font` export itself is unused.
// The font module must still be bundled, since these reads run when this module is evaluated.
export const font = localFont({ src: './font.woff2', variable: '--font-test' })
export const fontClassName = font.className
export const fontVariable = font.variable
export const fontAlias = font
