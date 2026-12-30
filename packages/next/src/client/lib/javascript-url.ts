// Adapted from React's sanitizeURL function found here: https://github.com/facebook/react/blob/b565373afd0cc1988497e1107106e851e8cfb261/packages/react-dom-bindings/src/shared/sanitizeURL.js

const isJavaScriptProtocol =
  // eslint-disable-next-line no-control-regex
  /^[\u0000-\u001F ]*j[\r\n\t]*a[\r\n\t]*v[\r\n\t]*a[\r\n\t]*s[\r\n\t]*c[\r\n\t]*r[\r\n\t]*i[\r\n\t]*p[\r\n\t]*t[\r\n\t]*:/i

export const BLOCKED_JAVASCRIPT_URL_ERROR =
  'Next.js has blocked a javascript: URL as a security precaution.'

export function isJavaScriptURLString(url: string): boolean {
  return isJavaScriptProtocol.test('' + (url as unknown as string))
}

export function assertNotJavaScriptURL(url: string): void {
  if (isJavaScriptURLString(url)) {
    throw new Error(BLOCKED_JAVASCRIPT_URL_ERROR)
  }
}
