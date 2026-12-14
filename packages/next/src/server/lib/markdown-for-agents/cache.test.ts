import { normalizeMarkdownAgentsConfig } from './config'
import { buildCachedMarkdown } from './cache'

const config = normalizeMarkdownAgentsConfig(true)

describe('buildCachedMarkdown', () => {
  it('returns undefined when the feature is off', () => {
    expect(
      buildCachedMarkdown({
        html: '<main><h1>Hi</h1></main>',
        url: '/hi',
        config: normalizeMarkdownAgentsConfig(false),
        authored: {},
      })
    ).toBeUndefined()
  })

  it('prefers authored page.md', () => {
    expect(
      buildCachedMarkdown({
        html: '<main><h1>Hi</h1></main>',
        url: '/hi',
        config,
        authored: { markdown: '# Authored\n' },
      })
    ).toBe('# Authored\n')
  })

  it('converts HTML when no sibling file exists', () => {
    const body = buildCachedMarkdown({
      html: '<html><body><header><nav>Nav</nav></header><main><h1>Hi</h1></main></body></html>',
      url: '/hi',
      config,
      authored: {},
    })
    expect(body).toContain('# Hi')
    expect(body).not.toContain('Nav')
  })

  describe('PPR shell (postponed)', () => {
    const shell =
      '<html><body><main><h1>Hi</h1><p>Loading...</p></main></body></html>'

    it('does not cache Markdown converted from the shell', () => {
      // A resume renders different HTML, so shell-derived Markdown is stale.
      expect(
        buildCachedMarkdown({
          html: shell,
          url: '/hi',
          config,
          authored: {},
          postponed: 'postponed-state',
        })
      ).toBeUndefined()
      expect(
        buildCachedMarkdown({
          html: shell,
          url: '/hi',
          config: normalizeMarkdownAgentsConfig({ mode: 'auto' }),
          authored: { markdown: '# Authored\n' },
          postponed: 'postponed-state',
        })
      ).toBeUndefined()
    })

    it('still caches authored page.md', () => {
      expect(
        buildCachedMarkdown({
          html: shell,
          url: '/hi',
          config,
          authored: { markdown: '# Authored\n' },
          postponed: 'postponed-state',
        })
      ).toBe('# Authored\n')
      expect(
        buildCachedMarkdown({
          html: shell,
          url: '/hi',
          config: normalizeMarkdownAgentsConfig({ mode: 'authored' }),
          authored: { markdown: '# Authored\n' },
          postponed: 'postponed-state',
        })
      ).toBe('# Authored\n')
    })

    it('still caches authored page.txt in prefer-authored mode', () => {
      expect(
        buildCachedMarkdown({
          html: shell,
          url: '/hi',
          config,
          authored: { plain: 'Authored text' },
          postponed: 'postponed-state',
        })
      ).toBe('Authored text\n')
    })
  })
})
