/*
  MIT License http://www.opensource.org/licenses/mit-license.php
  Author Tobias Koppers @sokra
*/
// css base code, injected by the css-loader
module.exports = function (useSourceMap: boolean) {
  var list: [
    string | number | null,
    string,
    string?,
    { sources: string[]; sourceRoot?: string }?,
  ][] & {
    i?: (
      modules:
        | string
        | [
            string | number | null,
            string,
            string?,
            { sources: string[]; sourceRoot?: string }?,
          ][],
      mediaQuery?: string,
      dedupe?: boolean
    ) => void
  } = [] // return the list of modules as css string

  list.toString = function toString() {
    return this.map(function (item) {
      var content = cssWithMappingToString(item, useSourceMap)

      if (item[2]) {
        return '@media '.concat(item[2], ' {').concat(content, '}')
      }

      return content
    }).join('')
  } // import a list of modules into the list

  list.i = function (modules, mediaQuery, dedupe) {
    if (typeof modules === 'string') {
      modules = [[null, modules, '']]
    }

    var alreadyImportedModules: Record<string | number, boolean> = {}

    if (dedupe) {
      for (var i = 0; i < this.length; i++) {
        var id = this[i][0]

        if (id != null) {
          alreadyImportedModules[id] = true
        }
      }
    }

    for (var _i = 0; _i < modules.length; _i++) {
      var item = (
        [] as (
          | string
          | number
          | { sources: string[]; sourceRoot?: string }
          | null
          | undefined
        )[]
      ).concat(modules[_i]) as [
        string | number | null,
        string,
        string?,
        { sources: string[]; sourceRoot?: string }?,
      ]

      if (dedupe && alreadyImportedModules[item[0] as string | number]) {
        continue
      }

      if (mediaQuery) {
        if (!item[2]) {
          item[2] = mediaQuery
        } else {
          item[2] = ''.concat(mediaQuery, ' and ').concat(item[2])
        }
      }

      list.push(item)
    }
  }

  return list
}

function cssWithMappingToString(
  item: [
    string | number | null,
    string,
    string?,
    { sources: string[]; sourceRoot?: string }?,
  ],
  useSourceMap: boolean
) {
  var content = item[1] || ''

  var cssMapping = item[3]

  if (!cssMapping) {
    return content
  }

  if (useSourceMap && typeof btoa === 'function') {
    var sourceMapping = toComment(cssMapping)
    var sourceURLs = cssMapping.sources.map(function (source: string) {
      return '/*# sourceURL='
        .concat(cssMapping!.sourceRoot || '')
        .concat(source, ' */')
    })
    return [content].concat(sourceURLs).concat([sourceMapping]).join('\n')
  }

  return [content].join('\n')
} // Adapted from convert-source-map (MIT)

function toComment(sourceMap: { sources: string[]; sourceRoot?: string }) {
  var base64 = btoa(unescape(encodeURIComponent(JSON.stringify(sourceMap))))
  var data =
    'sourceMappingURL=data:application/json;charset=utf-8;base64,'.concat(
      base64
    )
  return '/*# '.concat(data, ' */')
}
