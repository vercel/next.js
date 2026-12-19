const error = await Promise.resolve(new Error('async export value rejected'))
if (error) throw error

__turbopack_export_value__({ rejected: false })
