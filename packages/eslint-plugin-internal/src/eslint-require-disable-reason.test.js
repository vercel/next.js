const { Linter, RuleTester } = require('eslint')
const tsParser = require('@typescript-eslint/parser')
const rule = require('./eslint-require-disable-reason')

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: {
      ecmaVersion: 2020,
      sourceType: 'module',
      ecmaFeatures: { jsx: true },
    },
  },
})

// The tests guard core rules, so the disable comments refer to rules that
// RuleTester knows about.
const options = [{ rules: ['no-console', 'no-debugger'] }]

describe('require-disable-reason ESLint rule', () => {
  ruleTester.run('require-disable-reason', rule, {
    valid: [
      {
        code: `
          // Prints the build summary.
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
      },
      {
        code: `
          // The summary is the only output of this script, and it goes to
          // stdout so other tools can pipe it.
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
      },
      {
        code: `
          /* Prints the build summary. */
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
      },
      {
        code: `
          /**
           * Prints the build summary.
           */
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
      },
      {
        // A ternary branch can have a comment after the \`?\` or \`:\`.
        code: `
          const log = verbose
            ? // Prints the build summary.
              // eslint-disable-next-line no-console
              () => console.log(summary)
            : () => {}
        `,
        options,
      },
      {
        code: `
          // eslint-disable-next-line no-console -- prints the build summary
          console.log(summary)
        `,
        options,
      },
      {
        code: `console.log(summary) // eslint-disable-line no-console -- prints the build summary`,
        options,
      },
      {
        code: `
          /* eslint-disable-next-line no-console -- prints the build summary */
          console.log(summary)
        `,
        options,
      },
      {
        code: `
          // Prints the build summary.
          // oxlint-disable-next-line no-console
          console.log(summary)
        `,
        options,
      },
      {
        code: `console.log(summary) // oxlint-disable-line no-console -- prints the build summary`,
        options,
      },
      {
        code: `console.log(summary) // oxlint-disable-line no-console - prints the build summary`,
        options,
      },
      {
        code: `
          // oxlint-disable-next-line no-alert no-console -- prints the build summary
          alert(console.log(summary))
        `,
        options,
      },
      {
        // The marker used for casts that predate the rule.
        code: `
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
      },
      {
        // Rules that aren't guarded don't need a reason.
        code: `
          // eslint-disable-next-line no-alert
          alert(summary)
        `,
        options,
      },
      {
        code: `
          /* eslint-disable no-alert */
          alert(summary)
        `,
        options,
      },
      {
        code: `
          const el = (
            <div>
              {/* eslint-disable-next-line no-console -- logs render order in this fixture */}
              {console.log('render')}
            </div>
          )
        `,
        options,
      },
      {
        code: `
          const el = (
            <div>
              {/* Logs render order in this fixture. */}
              {/* eslint-disable-next-line no-console */}
              {console.log('render')}
            </div>
          )
        `,
        options,
      },
      {
        // Not a directive: ESLint only honors the block form of
        // `eslint-disable`.
        code: `
          // eslint-disable no-console
          const a = 1
        `,
        options,
      },
      {
        code: `// a comment that mentions eslint-disable-next-line no-console`,
        options,
      },
    ],
    invalid: [
      {
        code: `
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
        errors: [
          {
            messageId: 'missingReason',
            data: { rules: 'no-console', linter: 'eslint' },
          },
        ],
      },
      {
        code: `console.log(summary) // eslint-disable-line no-console`,
        options,
        errors: [{ messageId: 'missingReason' }],
      },
      {
        code: `
          // oxlint-disable-next-line no-alert, no-console
          alert(console.log(summary))
        `,
        options,
        errors: [
          {
            messageId: 'missingReason',
            data: { rules: 'no-console', linter: 'oxlint' },
          },
        ],
      },
      {
        code: `console.log(summary) // oxlint-disable-line no-console -- TODO fix this`,
        options,
        errors: [{ messageId: 'vagueReason' }],
      },
      {
        // Oxlint splits rule lists on whitespace as well as commas.
        code: `
          // oxlint-disable-next-line no-alert no-console
          alert(console.log(summary))
        `,
        options,
        errors: [
          {
            messageId: 'missingReason',
            data: { rules: 'no-console', linter: 'oxlint' },
          },
        ],
      },
      {
        code: `
          // oxlint-disable no-alert no-console
          alert(console.log(summary))
        `,
        options,
        errors: [
          {
            messageId: 'rangeDisable',
            data: { rules: 'no-console', linter: 'oxlint' },
          },
        ],
      },
      {
        // Oxlint starts descriptions on whitespace-bounded `-` or any `--`.
        code: `
          // oxlint-disable-next-line no-console - TODO fix this
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'vagueReason' }],
      },
      {
        code: `
          // oxlint-disable no-console - prints the build summary
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'rangeDisable' }],
      },
      {
        code: `
          // oxlint-disable-next-line no-console --
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'missingReason' }],
      },
      {
        code: `
          // oxlint-disable-next-line no-console--TODO
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'vagueReason' }],
      },
      {
        // A tool directive is not a reason, even across linters.
        code: `
          // oxlint-disable-next-line no-alert
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'missingReason' }],
      },
      {
        // Only the guarded rules are named in the message.
        code: `
          // eslint-disable-next-line no-alert, no-console
          alert(console.log(summary))
        `,
        options,
        errors: [
          {
            messageId: 'missingReason',
            data: { rules: 'no-console', linter: 'eslint' },
          },
        ],
      },
      {
        // A directive with no rule list turns off the guarded rules too.
        code: `
          // eslint-disable-next-line
          console.log(summary)
        `,
        options,
        errors: [
          {
            messageId: 'missingReason',
            data: { rules: 'no-console, no-debugger', linter: 'eslint' },
          },
        ],
      },
      {
        code: `
          // eslint-disable-next-line no-console -- TODO fix this
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'vagueReason' }],
      },
      {
        code: `
          // eslint-disable-next-line no-console -- needed for types
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'vagueReason' }],
      },
      {
        code: `
          // TODO fix this
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'vagueReason' }],
      },
      {
        // A blank line separates the comment from the disable comment.
        code: `
          // Prints the build summary.

          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'missingReason' }],
      },
      {
        // A comment trailing code on the line above isn't a reason.
        code: `
          const summary = getSummary() // prints the build summary
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'missingReason' }],
      },
      {
        // Tool directives aren't reasons.
        code: `
          // @ts-expect-error summary is untyped
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'missingReason' }],
      },
      ...['oxfmt-ignore', 'prettier-ignore'].map((directive) => ({
        code: `
          // ${directive}
          // eslint-disable-next-line no-console
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'missingReason' }],
      })),
      {
        // A trailing disable comment takes its reason after \` -- \`; a
        // comment above the code line doesn't count.
        code: `
          // Prints the build summary.
          console.log(summary) // eslint-disable-line no-console
        `,
        options,
        errors: [{ messageId: 'missingReason' }],
      },
      {
        code: `
          /* oxlint-disable no-console -- prints the build summary */
          console.log(summary)
          /* oxlint-enable no-console */
        `,
        options,
        errors: [{ messageId: 'rangeDisable' }],
      },
      {
        code: `
          // oxlint-disable no-console
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'rangeDisable' }],
      },
      {
        code: `
          /* eslint-disable no-console -- prints the build summary */
          console.log(summary)
        `,
        options,
        errors: [{ messageId: 'rangeDisable' }],
      },
    ],
  })

  describe('under Oxlint parser', () => {
    const linter = new Linter()

    function lintWithOxlintParser(code) {
      return linter.verify(
        code,
        [
          {
            languageOptions: {
              parser: {
                name: 'oxlint',
                parseForESLint: tsParser.parseForESLint,
              },
              parserOptions: {
                ecmaVersion: 2020,
                sourceType: 'module',
              },
            },
            plugins: {
              '@next/internal': {
                rules: { 'require-disable-reason': rule },
              },
            },
            rules: {
              '@next/internal/require-disable-reason': ['error', ...options],
            },
          },
        ],
        {
          // Skip ESLint's directive parser so Oxlint-only forms on
          // `eslint-disable*` comments reach the rule directly.
          allowInlineConfig: false,
        }
      )
    }

    it('accepts single-hyphen inline reasons on eslint-disable-line', () => {
      expect(
        lintWithOxlintParser(
          `console.log(summary) // eslint-disable-line no-console - prints the build summary`
        )
      ).toEqual([])
    })

    it('rejects line-comment // eslint-disable as a range disable', () => {
      const messages = lintWithOxlintParser(`
        // eslint-disable no-console
        console.log(summary)
      `)
      expect(messages).toHaveLength(1)
      expect(messages[0].messageId).toBe('rangeDisable')
      expect(messages[0].message).toContain('eslint-disable-next-line')
    })

    it('catches whitespace-separated rule lists on eslint-disable-next-line', () => {
      const messages = lintWithOxlintParser(`
        // eslint-disable-next-line no-alert no-console
        alert(console.log(summary))
      `)
      expect(messages).toHaveLength(1)
      expect(messages[0].messageId).toBe('missingReason')
    })

    it('catches single-hyphen vague reasons and trailing -- on eslint-disable-next-line', () => {
      const vague = lintWithOxlintParser(`
        // eslint-disable-next-line no-console - TODO fix this
        console.log(summary)
      `)
      expect(vague).toHaveLength(1)
      expect(vague[0].messageId).toBe('vagueReason')

      const trailing = lintWithOxlintParser(`
        // eslint-disable-next-line no-console --
        console.log(summary)
      `)
      expect(trailing).toHaveLength(1)
      expect(trailing[0].messageId).toBe('missingReason')
    })
  })
})
