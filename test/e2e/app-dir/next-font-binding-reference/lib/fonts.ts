import localFont from 'next/font/local'

export const myFont = localFont({ src: './my-font.woff2' })

// Reads the exported `next/font` binding from another export of the same module, while `myFont`
// itself is not imported anywhere. With Turbopack, this used to fail at build time with
// `ReferenceError: myFont is not defined`.
export const fontClassName = myFont.className
