import type { Warning as PostCSSWarning } from 'postcss'

/**
 * **PostCSS Plugin Warning**
 *
 * Loader wrapper for postcss plugin warnings (`root.messages`)
 *
 * @class Warning
 * @extends Error
 *
 * @param {Object} warning PostCSS Warning
 */
export default class Warning extends Error {
  stack: any
  constructor(warning: PostCSSWarning) {
    super(warning.toString())

    const { text, line, column, plugin } = warning

    this.name = 'Warning'

    this.message = `${this.name}\n\n`

    if (typeof line !== 'undefined') {
      this.message += `(${line}:${column}) `
    }

    this.message += plugin ? `${plugin}: ` : ''
    this.message += text

    this.stack = false
  }
}
