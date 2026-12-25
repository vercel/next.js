// `*.css` on a `.module.css` file only appends an existing extension, so the
// file keeps being handled as a CSS module
import styles from '../../styles.module.css' with { turbopackAs: '*.css' }
// The same file imported without the attribute must resolve to the same
// module, so both imports get the same exports object
import plainStyles from '../../styles.module.css'

export default function Page() {
  return (
    <>
      <p id="as-css-module">{typeof styles.foo}</p>
      <p id="as-css-module-same">{String(styles === plainStyles)}</p>
    </>
  )
}
