/**
 * produces more readable snapshots by stripping tags and auto formatting
 */
export function formatHtmlText(html: string) {
  let depth = 0
  return html
    .replace(/<!--[\s\S]*?-->/g, '') // strip comments
    .replace(/>\s*</g, '><')
    .replace(/</g, '\n<')
    .split('\n')
    .map((line) => {
      if (/^<\//.test(line)) depth--
      let txt = line.replace(/<[^>]+>/g, '').trim()
      if (txt) {
        txt = txt
          .replace(/&quot;/g, '"')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&')
      }
      const out = txt ? '  '.repeat(Math.max(depth, 0)) + txt : ''
      if (/^<[^/!][^>]*[^/]?>/.test(line)) depth++
      return out
    })
    .filter(Boolean)
    .join('\n')
}

export function formatMiddlewareOutput(cliOutput: string) {
  return (
    cliOutput.match(
      /==== MIDDLEWARE START ====(.*?)==== MIDDLEWARE END ====/s
    )?.[1] ?? ''
  ).trim()
}
