export const errorThemeCss =
  ':root{--next-error-bg:#fff;--next-error-fg:#171717;--next-error-muted:#666;--next-error-border:rgba(0,0,0,.08)}' +
  '@media(prefers-color-scheme:dark){:root{--next-error-bg:#0a0a0a;--next-error-fg:#ededed;--next-error-muted:#a0a0a0;--next-error-border:rgba(255,255,255,.14)}}' +
  'body{margin:0;color:var(--next-error-fg);background:var(--next-error-bg)}' +
  '.next-error-container,.next-error-actions,.next-error-container button{display:flex;align-items:center}' +
  '.next-error-container,.next-error-container button{justify-content:center}' +
  '.next-error-container{font-family:system-ui,sans-serif;height:100vh}' +
  '.next-error-container>div{margin-top:-32px;max-width:325px;padding:32px 28px;text-align:left}' +
  '.next-error-container svg{margin-bottom:24px}' +
  '.next-error-container h1{font-size:24px;font-weight:500;letter-spacing:-.02em;line-height:32px;margin:0 0 12px;color:var(--next-error-fg)}' +
  '.next-error-container p{font-size:14px;font-weight:400;line-height:21px;margin:0 0 20px;color:var(--next-error-fg)}' +
  '.next-error-container form{margin:0}' +
  '.next-error-actions{gap:8px}' +
  '.next-error-container button{display:inline-flex;height:32px;padding:0 12px;font-size:14px;font-weight:500;line-height:20px;border-radius:6px;cursor:pointer;color:var(--next-error-bg);background:var(--next-error-fg);border:0}' +
  '.next-error-container .next-error-secondary{color:var(--next-error-fg);background:0 0;border:1px solid var(--next-error-border)}' +
  '.next-error-digest{position:fixed;inset:auto 0 32px;text-align:center;font:12px/18px ui-monospace,monospace;margin:0;color:var(--next-error-muted)}'

export function WarningIcon() {
  return (
    <svg width="32" height="32" viewBox="-0.2 -1.5 32 32" fill="none">
      <path
        d="M16.9 0c1.2 0 2.2.7 2.7 1.7L31.4 26.1c.7 1.4-.3 2.9-1.8 2.9H2c-1.5 0-2.4-1.5-1.8-2.9L12 1.7C12.5.7 13.5 0 14.7 0h2.2zM3.6 26H28L16.9 3h-2.2L3.6 26zm12.2-7a2 2 0 110 4 2 2 0 010-4zm1.5-2.5h-3v-8h3v8z"
        fill="var(--next-error-fg)"
      />
    </svg>
  )
}
