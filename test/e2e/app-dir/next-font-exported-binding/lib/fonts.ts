import localFont from 'next/font/local'

// The font loader call is transformed into an import of the font module that is
// exported through `export { monoFont }`, while `fontClasses` reads the same
// binding when this module is evaluated.
export const monoFont = localFont({ src: '../fonts/font1_roboto.woff2' })
export const fontClasses = monoFont.className
