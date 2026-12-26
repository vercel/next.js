'use client'

import dynamic from 'next/dynamic'
import './g1.css'
import styles from './content.module.css'
import './g2.css'

const Panel = dynamic(() => import('./panel'))

export function Content() {
  return (
    <main>
      <p id="overridden-by-g1">g1</p>
      <p id="overridden-by-module" className={`text ${styles.text}`}>
        module
      </p>
      <p id="overridden-by-g2" className={`${styles.text} last`}>
        g2
      </p>
      <Panel />
    </main>
  )
}
