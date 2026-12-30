// Require dynamically so static tracing cannot find ./dynamic-value without walking require.cache.
module.exports = require(process.env.DYNAMIC_BUILD_DEPENDENCY_VALUE)
