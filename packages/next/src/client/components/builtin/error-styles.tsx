export const errorThemeCss =
  ':root{--bg:#fff;--fg:#171717;--m:#666;--b:rgba(0,0,0,.08)}' +
  '@media(prefers-color-scheme:dark){:root{--bg:#0a0a0a;--fg:#ededed;--m:#a0a0a0;--b:rgba(255,255,255,.14)}}' +
  'body{margin:0;color:var(--fg);background:var(--bg);font-family:system-ui,sans-serif}' +
  '.ne,.ne-g,.ne button{display:flex;align-items:center}' +
  '.ne,.ne button{justify-content:center}' +
  '.ne{height:100vh}' +
  '.ne>div{margin-top:-32px;max-width:325px;padding:32px 28px;text-align:left}' +
  '.ne svg{margin-bottom:24px}' +
  '.ne h1{font-size:24px;font-weight:500;letter-spacing:-.02em;line-height:32px;margin:0 0 12px}' +
  '.ne p{font-size:14px;line-height:21px;margin:0 0 20px}' +
  '.ne form{margin:0}' +
  '.ne-g{gap:8px}' +
  '.ne button{display:inline-flex;height:32px;padding:0 12px;font-size:14px;font-weight:500;line-height:20px;border-radius:6px;cursor:pointer;color:var(--bg);background:var(--fg);border:0}' +
  '.ne .ne-s{color:var(--fg);background:0 0;border:1px solid var(--b)}' +
  '.ne-d{position:fixed;inset:auto 0 32px;text-align:center;font:12px/18px ui-monospace,monospace;margin:0;color:var(--m)}'

export function WarningIcon() {
  return (
    <svg width="32" height="32" viewBox="-0.2 -1.5 32 32" fill="none">
      <path
        d="M16.9 0c1.2 0 2.2.7 2.7 1.7L31.4 26.1c.7 1.4-.3 2.9-1.8 2.9H2c-1.5 0-2.4-1.5-1.8-2.9L12 1.7C12.5.7 13.5 0 14.7 0h2.2zM3.6 26H28L16.9 3h-2.2L3.6 26zm12.2-7a2 2 0 110 4 2 2 0 010-4zm1.5-2.5h-3v-8h3v8z"
        fill="var(--fg)"
      />
    </svg>
  )
}
