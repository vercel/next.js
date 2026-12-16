import { Google_Sans } from 'next/font/google'

// Default options: `adjustFontFallback` is enabled, so a size-adjusted
// `Google Sans Fallback` face should be generated.
const googleSans = Google_Sans({ weight: 'variable', subsets: ['latin'] })

export default function WithGoogleSans() {
  return (
    <div id="with-google-sans" className={googleSans.className}>
      {JSON.stringify(googleSans)}
    </div>
  )
}
