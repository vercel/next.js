import React from 'react'

export default function WebpackRemoteComponent() {
  // A hook also verifies the remote is using the renderer's React instance.
  const [message] = React.useState('next/dynamic from webpack remote')
  return React.createElement('p', { id: 'remote-react-component' }, message)
}
