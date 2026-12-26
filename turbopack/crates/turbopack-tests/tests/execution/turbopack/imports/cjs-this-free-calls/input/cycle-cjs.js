'use strict'

// Requiring the importer back forms an evaluation cycle, so the importer can observe this module
// before `cycleExport` is written.
require('./cycle-importer.js')
exports.cycleExport = function () {
  return 'cycle'
}
