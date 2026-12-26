// Imports some of the page's CSS again, in the reverse order, plus its own.
import './g2.css'
import styles from './content.module.css'
import './panel.css'

export default function Panel() {
  return (
    <p id="panel" className={styles.text}>
      panel
    </p>
  )
}
