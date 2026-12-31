module.exports = {
  async headers() {
    return [
      {
        source: '/',
        has: [{ type: 'query', key: 'csp' }],
        headers: [
          { key: 'Content-Security-Policy', value: "script-src 'self'" },
        ],
      },
    ]
  },
}
