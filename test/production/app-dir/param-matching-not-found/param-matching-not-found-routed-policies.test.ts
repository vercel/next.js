import { describeNotFoundCoherence } from './param-matching-not-found.util'

describeNotFoundCoherence([
  ['generated-missing', '/[lang]/a', '/[lang]/b'],
  ['missing-ancestor', '/[lang]/a', '/[lang]'],
  ['route-group-missing', '/[lang]/a', '/[lang]/b'],
  ['parallel-missing', '/[lang]', null],
])
