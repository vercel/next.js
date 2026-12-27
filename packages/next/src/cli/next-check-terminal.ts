// What a page says is printed too: its errors, labels and text. Colors and line
// breaks stay, any other control character could drive the terminal.
export function withoutTerminalControls(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /(\x1b\[[\d;]*m)|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
    (_, color: string | undefined) => color ?? ''
  )
}
