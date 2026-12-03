// An ESM module, not loader output, that reads webpack's module.id and module.hot.
export default { id: typeof module.id, hot: typeof module.hot }
