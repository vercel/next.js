import { withoutTerminalControls } from './next-check-terminal'

describe('withoutTerminalControls', () => {
  it('drops control characters a page could put in its text', () => {
    expect(
      withoutTerminalControls('<p#\x1b]52;c;ZXZpbA==\x07> \x9b2Jmoved\r\x7f')
    ).toBe('<p#]52;c;ZXZpbA==> 2Jmoved')
  })

  it('keeps colors, tabs and line breaks', () => {
    const text = '\x1b[1mnext check\x1b[22m\n\t\x1b[38;5;1m✗\x1b[39m /'
    expect(withoutTerminalControls(text)).toBe(text)
  })
})
