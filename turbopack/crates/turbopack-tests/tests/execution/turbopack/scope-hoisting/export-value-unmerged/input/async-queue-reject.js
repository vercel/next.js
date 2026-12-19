await new Promise((resolve) => setTimeout(resolve, 0))

const error = new Error('queued async export value rejected')
if (error) throw error

__turbopack_export_value__({ rejected: false })
