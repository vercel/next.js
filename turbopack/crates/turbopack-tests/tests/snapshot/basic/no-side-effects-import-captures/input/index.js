import { factory, unannotated } from './library.js'

factory()
factory`standalone tag`

const alias = factory
alias()

// oxfmt-ignore
const parenthesizedAlias = (factory)
parenthesizedAlias()

const { name } = factory
console.log(name)

// A generated marker must not apply to the outer invocation.
factory()()
factory()`outer tag`
unannotated()
