import { htmlEscapeAttributeString } from '../../shared/lib/htmlescape'
import { TURBOPACK_BOOTSTRAP_ATTRIBUTE } from '../get-page-files'

/**
 * The Turbopack runtime script that React writes as the App Router's bootstrap
 * script, and the bootstrap data to add to it.
 *
 * React places bootstrap scripts right after the completed shell (in a PPR
 * prelude when it has a shell, otherwise during the resume), so the app starts
 * only once the shell, including its `beforeInteractive` scripts, has been
 * parsed. React can't add data attributes to bootstrap scripts, so the HTML
 * stream is rewritten to add the bootstrap data to that tag.
 */
export type TurbopackBootstrapScript = {
  src: string
  integrity: string | undefined
  crossOrigin: undefined | '' | 'anonymous' | 'use-credentials'
  nonce: string | undefined
  /** The `[chunks, runtimeModuleIds]` JSON tuple. */
  bootstrapData: string
}

const encoder = new TextEncoder()

/**
 * Escapes an attribute value the way React's Fizz renderer does
 * (`escapeTextForBrowser`), so the tag React wrote can be matched exactly.
 */
function escapeLikeReact(value: string): string {
  return value.replace(/["&'<>]/g, (char) => {
    switch (char) {
      case '"':
        return '&quot;'
      case '&':
        return '&amp;'
      case "'":
        return '&#x27;'
      case '<':
        return '&lt;'
      default:
        return '&gt;'
    }
  })
}

const ID_ATTRIBUTE = encoder.encode(' id="')
const ASYNC_SCRIPT_END = encoder.encode(' async=""></script>')
// React's completed-shell id is `_<idPrefix>R_`; anything longer isn't it.
const MAX_ID_LENGTH = 256
const QUOTE = 0x22
const LESS_THAN = 0x3c
const GREATER_THAN = 0x3e

function startsWithAt(data: Uint8Array, offset: number, part: Uint8Array) {
  if (data.length - offset < part.length) return false
  for (let i = 0; i < part.length; i++) {
    if (data[offset + i] !== part[i]) return false
  }
  return true
}

/** Whether `data` from `offset` to its end is a prefix of `part`. */
function isPrefixAt(data: Uint8Array, offset: number, part: Uint8Array) {
  const length = data.length - offset
  if (length > part.length) return false
  for (let i = 0; i < length; i++) {
    if (data[offset + i] !== part[i]) return false
  }
  return true
}

function indexOfFrom(data: Uint8Array, part: Uint8Array, from: number) {
  const first = part[0]
  const last = data.length - part.length
  // Find candidates with the native search for the first byte, and only
  // compare the rest of `part` there.
  for (let i = data.indexOf(first, from); i !== -1 && i <= last; ) {
    if (startsWithAt(data, i, part)) return i
    i = data.indexOf(first, i + 1)
  }
  return -1
}

function concat(a: Uint8Array, b: Uint8Array) {
  if (a.length === 0) return b
  const result = new Uint8Array(a.length + b.length)
  result.set(a)
  result.set(b, a.length)
  return result
}

type ContinuationMatch = 'match' | 'no-match' | 'need-more'

/**
 * Checks what follows React's known attributes: an optional completed-shell
 * `id` attribute, then the end of the async script.
 */
function matchContinuation(
  data: Uint8Array,
  offset: number
): ContinuationMatch {
  if (startsWithAt(data, offset, ASYNC_SCRIPT_END)) return 'match'
  if (isPrefixAt(data, offset, ASYNC_SCRIPT_END)) return 'need-more'
  if (startsWithAt(data, offset, ID_ATTRIBUTE)) {
    const idStart = offset + ID_ATTRIBUTE.length
    for (let i = idStart; i < data.length; i++) {
      const byte = data[i]
      if (byte === QUOTE) {
        if (startsWithAt(data, i + 1, ASYNC_SCRIPT_END)) return 'match'
        return isPrefixAt(data, i + 1, ASYNC_SCRIPT_END)
          ? 'need-more'
          : 'no-match'
      }
      // React escapes these in attribute values.
      if (byte === LESS_THAN || byte === GREATER_THAN) return 'no-match'
      if (i - idStart >= MAX_ID_LENGTH) return 'no-match'
    }
    return 'need-more'
  }
  return isPrefixAt(data, offset, ID_ATTRIBUTE) ? 'need-more' : 'no-match'
}

/**
 * Adds the `data-turbopack-bootstrap` attribute to the first Turbopack runtime
 * bootstrap script React wrote, matching React's exact serialization:
 * `<script src="…"[ nonce="…"][ integrity="…"][ crossorigin="…"][ id="…"]
 * async=""></script>`. Only bytes that could be the start of that tag are held
 * back between chunks; everything else passes through unchanged. A tag is
 * never split across output chunks.
 *
 * React only writes the nonce when its render options have one, which isn't
 * the case for every render (e.g. prerenders), so the tag is also matched
 * without the nonce. A nonce that is present must be the expected one.
 */
export function createTurbopackBootstrapAttributeRewriter(
  script: TurbopackBootstrapScript
) {
  const srcAttribute = `<script src="${escapeLikeReact(script.src)}"`
  let otherAttributes = ''
  if (script.integrity !== undefined) {
    otherAttributes += ` integrity="${escapeLikeReact(script.integrity)}"`
  }
  if (script.crossOrigin != null) {
    // React only writes `use-credentials` or an empty value.
    otherAttributes += ` crossorigin="${
      script.crossOrigin === 'use-credentials' ? 'use-credentials' : ''
    }"`
  }
  const srcAttributeBytes = encoder.encode(srcAttribute)
  // Every tag start begins with the `src` attribute.
  const tagStarts = [encoder.encode(srcAttribute + otherAttributes)]
  if (script.nonce !== undefined) {
    tagStarts.unshift(
      encoder.encode(
        `${srcAttribute} nonce="${escapeLikeReact(script.nonce)}"${otherAttributes}`
      )
    )
  }
  const attribute = encoder.encode(
    ` ${TURBOPACK_BOOTSTRAP_ATTRIBUTE}="${htmlEscapeAttributeString(
      script.bootstrapData
    )}"`
  )

  let pending: Uint8Array = new Uint8Array(0)
  let done = false

  /**
   * Whether the tag React wrote starts at `start`: a complete match, not one,
   * or more bytes are needed to decide. Every alternative is checked, because
   * bytes that complete one (e.g. without the nonce) can still be the start of
   * another (with the nonce).
   */
  function matchTagAt(data: Uint8Array, start: number): ContinuationMatch {
    let result: ContinuationMatch = 'no-match'
    for (const tagStart of tagStarts) {
      const match = startsWithAt(data, start, tagStart)
        ? matchContinuation(data, start + tagStart.length)
        : isPrefixAt(data, start, tagStart)
          ? 'need-more'
          : 'no-match'
      if (match === 'match') return match
      if (match === 'need-more') result = match
    }
    return result
  }

  /** Returns the chunks to emit for `chunk`, holding back a possible match. */
  function push(chunk: Uint8Array): Uint8Array[] {
    if (done) return [chunk]

    const data = concat(pending, chunk)
    pending = new Uint8Array(0)

    let searchFrom = 0
    while (true) {
      const start = indexOfFrom(data, srcAttributeBytes, searchFrom)
      if (start === -1) {
        // Hold back the longest tail that could still become the `src`
        // attribute.
        let keep = Math.min(
          srcAttributeBytes.length - 1,
          data.length - searchFrom
        )
        while (
          keep > 0 &&
          !isPrefixAt(data, data.length - keep, srcAttributeBytes)
        ) {
          keep--
        }
        pending = data.slice(data.length - keep)
        return keep === data.length
          ? []
          : [data.subarray(0, data.length - keep)]
      }

      const match = matchTagAt(data, start)
      if (match === 'match') {
        done = true
        // Emit the decorated tag in one chunk, together with what came before
        // it, so that later transforms that insert HTML between chunks can't
        // split it or insert before it.
        const insertAt = start + srcAttributeBytes.length
        const result = new Uint8Array(data.length + attribute.length)
        result.set(data.subarray(0, insertAt))
        result.set(attribute, insertAt)
        result.set(data.subarray(insertAt), insertAt + attribute.length)
        return [result]
      }
      if (match === 'need-more') {
        pending = data.slice(start)
        return start === 0 ? [] : [data.subarray(0, start)]
      }
      searchFrom = start + 1
    }
  }

  /** Returns the held-back bytes once the stream ends. */
  function flush(): Uint8Array[] {
    const rest = pending
    pending = new Uint8Array(0)
    return rest.length === 0 ? [] : [rest]
  }

  return { push, flush }
}

export function createTurbopackBootstrapAttributeTransformStream(
  script: TurbopackBootstrapScript
): TransformStream<Uint8Array, Uint8Array> {
  const rewriter = createTurbopackBootstrapAttributeRewriter(script)
  return new TransformStream({
    transform(chunk, controller) {
      for (const part of rewriter.push(chunk)) controller.enqueue(part)
    },
    flush(controller) {
      for (const part of rewriter.flush()) controller.enqueue(part)
    },
  })
}
