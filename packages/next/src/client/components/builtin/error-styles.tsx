const buttonBase = {
  boxSizing: 'border-box' as const,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '32px',
  padding: '0 12px',
  border: 'none',
  borderRadius: '9999px',
  fontFamily: 'inherit',
  fontSize: '14px',
  fontWeight: 500,
  lineHeight: '20px',
  cursor: 'pointer',
} as const

export const errorStyles = {
  container: {
    boxSizing: 'border-box' as const,
    minHeight: '100vh',
    padding: '32px 24px',
    display: 'flex',
    flexDirection: 'column' as const,
    alignItems: 'center',
    justifyContent: 'center',
    gap: '24px',
    textAlign: 'center' as const,
    background: 'var(--next-error-bg)',
    color: 'var(--next-error-fg)',
    fontFamily:
      'Geist,system-ui,"Segoe UI",Roboto,Helvetica,Arial,sans-serif,"Apple Color Emoji","Segoe UI Emoji"',
    WebkitFontSmoothing: 'antialiased',
  },
  title: {
    fontSize: '24px',
    fontWeight: 500,
    lineHeight: '32px',
    letterSpacing: '-0.04em',
    margin: 0,
  },
  message: {
    fontSize: '20px',
    fontWeight: 400,
    lineHeight: '32px',
    margin: 0,
    color: 'var(--next-error-muted)',
  },
  actions: {
    display: 'flex',
    gap: '8px',
  },
  form: {
    margin: 0,
  },
  button: {
    ...buttonBase,
    background: 'var(--next-error-button-bg)',
    color: 'var(--next-error-button-fg)',
  },
  buttonSecondary: {
    ...buttonBase,
    background: 'var(--next-error-button-secondary-bg)',
    color: 'var(--next-error-button-secondary-fg)',
  },
  digest: {
    position: 'fixed' as const,
    inset: 'auto 0 32px',
    margin: 0,
    fontFamily:
      '"Geist Mono",ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace',
    fontSize: '12px',
    lineHeight: '16px',
    color: 'var(--next-error-muted)',
    userSelect: 'all' as const,
    WebkitUserSelect: 'all' as const,
  },
} as const

export const statusThemeCss = `
body{margin:0}
[data-next-error]{--next-error-bg:#fff;--next-error-fg:#000;--next-error-muted:#4d4d4d}
@media (prefers-color-scheme:dark){[data-next-error]{--next-error-bg:#000;--next-error-fg:#fff;--next-error-muted:#a0a0a0}}
`.replace(/\n/g, '')

const buttonThemeCss = `
[data-next-error]{--next-error-button-bg:#171717;--next-error-button-fg:#fff;--next-error-button-secondary-bg:#fff;--next-error-button-secondary-fg:#171717;--next-error-border:rgba(0,0,0,.08)}
@media (prefers-color-scheme:dark){[data-next-error]{--next-error-button-bg:#ededed;--next-error-button-fg:#0a0a0a;--next-error-button-secondary-bg:#0a0a0a;--next-error-button-secondary-fg:#ededed;--next-error-border:rgba(255,255,255,.145)}}
[data-next-error] button{transition:opacity .15s ease,box-shadow .15s ease}
[data-next-error] button:hover{opacity:.88}
[data-next-error] button[type="button"]{box-shadow:0 0 0 1px var(--next-error-border)}
[data-next-error] button[type="button"]:hover{opacity:1;box-shadow:0 0 0 1px var(--next-error-border),inset 0 0 0 999px var(--next-error-border)}
[data-next-error] button:focus-visible{outline:2px solid #0070f3;outline-offset:2px}
`.replace(/\n/g, '')

export const errorThemeCss = statusThemeCss + buttonThemeCss
