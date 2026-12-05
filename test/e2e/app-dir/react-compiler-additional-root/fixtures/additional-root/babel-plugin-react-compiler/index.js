// A stand-in for `babel-plugin-react-compiler`, so that the plugin can live
// outside of the project root. This suite covers how Turbopack hands the
// plugin's path to `babel-loader`, not what the plugin does, so it only records
// that it ran.
module.exports = function stubReactCompiler({ types: t }) {
  return {
    name: 'stub-react-compiler',
    visitor: {
      Program(path) {
        path.unshiftContainer(
          'body',
          t.expressionStatement(
            t.assignmentExpression(
              '=',
              t.memberExpression(
                t.identifier('globalThis'),
                t.identifier('__stubReactCompilerRan')
              ),
              t.booleanLiteral(true)
            )
          )
        )
      },
    },
  }
}
