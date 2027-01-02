// Resolves to this package (self-reference), even though
// `node_modules/my-self-pkg` is a symlink to a different package.
export { value } from 'my-self-pkg/value'
