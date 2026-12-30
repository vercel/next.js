;(() => {
  // Inlined into classic federation's generated share consumer.
  function parseSharedVersion(value) {
    const match =
      /^v?(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
        value
      )
    if (!match) return null
    const components = match.slice(1, 4)
    const firstPartial = components.findIndex(
      (part) => part === undefined || /^[xX*]$/.test(part)
    )
    const precision = firstPartial === -1 ? 3 : firstPartial
    const parts = components.map((part, index) =>
      index < precision ? Number(part) : 0
    )
    if (!parts.every(Number.isSafeInteger)) return null
    const pre = precision === 3 ? (match[4]?.split('.') ?? []) : []
    if (pre.some((part) => /^0\d+$/.test(part))) return null
    return { parts, pre, precision }
  }

  function compareSharedVersions(a, b) {
    for (let index = 0; index < 3; index++) {
      if (a.parts[index] !== b.parts[index])
        return a.parts[index] - b.parts[index]
    }
    if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length
    for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
      const left = a.pre[index]
      const right = b.pre[index]
      if (left === undefined) return -1
      if (right === undefined) return 1
      if (left === right) continue
      const leftNumeric = /^\d+$/.test(left)
      const rightNumeric = /^\d+$/.test(right)
      if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
      if (leftNumeric && left.length !== right.length) {
        return left.length - right.length
      }
      return left < right ? -1 : 1
    }
    return 0
  }

  function compareSharedVersionStrings(a, b) {
    const left = parseSharedVersion(a)
    const right = parseSharedVersion(b)
    if (!left) return right ? -1 : 0
    if (!right) return 1
    return compareSharedVersions(left, right)
  }

  // A partial version represents a range up to the next component boundary.
  // Use the earliest prerelease at that boundary when it is exclusive.
  function nextSharedVersion(version, precision) {
    const parts = version.parts.map((part, index) => {
      if (index === precision - 1) return part + 1
      return index < precision ? part : 0
    })
    return { parts, pre: ['0'] }
  }

  function matchesShareComparator(version, operator, target) {
    const { precision } = target
    if (precision === 0) return operator !== '<' && operator !== '>'
    const compare = compareSharedVersions(version, target)
    switch (operator) {
      case '^': {
        const firstNonzero = target.parts.findIndex((part) => part !== 0)
        const upper =
          firstNonzero === -1
            ? precision
            : Math.min(firstNonzero + 1, precision)
        return (
          compare >= 0 &&
          compareSharedVersions(version, nextSharedVersion(target, upper)) < 0
        )
      }
      case '~':
      case '~>':
        return (
          compare >= 0 &&
          compareSharedVersions(
            version,
            nextSharedVersion(target, Math.min(2, precision))
          ) < 0
        )
      case '>=':
        return compare >= 0
      case '>':
        return precision === 3
          ? compare > 0
          : compareSharedVersions(
              version,
              nextSharedVersion(target, precision)
            ) >= 0
      case '<=':
        return precision === 3
          ? compare <= 0
          : compareSharedVersions(
              version,
              nextSharedVersion(target, precision)
            ) < 0
      case '<':
        return precision === 3
          ? compare < 0
          : compareSharedVersions(version, { ...target, pre: ['0'] }) < 0
      default:
        return precision === 3
          ? compare === 0
          : compare >= 0 &&
              compareSharedVersions(
                version,
                nextSharedVersion(target, precision)
              ) < 0
    }
  }

  function satisfiesSharedVersion(value, range) {
    // A disabled requirement is not a wildcard: it also permits prereleases.
    if (!range) return true
    const version = parseSharedVersion(value)
    if (!version) return false
    return range.split('||').some((alternative) => {
      const hyphen = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(alternative)
      const terms = hyphen
        ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`]
        : alternative
            .trim()
            .replace(/(<=|>=|~>|[<>=~^])\s+/g, '$1')
            .split(/\s+/)
      let permitsPrerelease = !version.pre.length
      return (
        terms.every((term) => {
          const [, operator = '=', operand] = /^(<=|>=|~>|[<>=~^])?(.*)$/.exec(
            term
          )
          const target = parseSharedVersion(operand)
          if (!target) return false
          // A prerelease must be opted into at the same major/minor/patch.
          if (
            target.pre.length &&
            target.parts.every((part, index) => part === version.parts[index])
          ) {
            permitsPrerelease = true
          }
          return matchesShareComparator(version, operator, target)
        }) && permitsPrerelease
      )
    })
  }

  return { satisfiesSharedVersion, compareSharedVersionStrings }
})()
