import { describeNotFoundCoherence } from './param-matching-not-found.util'

describeNotFoundCoherence([
  ['explicit-mismatch', '/[lang]/a', '/[lang]/b'],
  ['missing-sibling', '/[lang]/a', '/[lang]/b'],
  ['missing-policy-key', '/[lang]/a', '/[lang]/b/[slug]'],
  ['inherited-override', '/[lang]/a', '/[lang]/b'],
])
