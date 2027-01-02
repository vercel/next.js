async function load() {
  const { message } = await import('nextRemote/message')
  document.getElementById('webpack-message').textContent = message

  // The consumer has no local fallback and requires the package's inferred version.
  const { default: provider } = await import('inferred-provider')
  document.getElementById('webpack-provider').textContent = provider
}

void load()
