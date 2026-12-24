// The command line of `npm run build` stays in package.json; this adds what it cannot say. With TRADERSPOST_STRICT set (the pinned
// CI entries and `sdk:build`) an esbuild warning fails the build, which tsup otherwise prints and exits 0 on.
export default {
    esbuildPlugins: process.env.TRADERSPOST_STRICT
        ? [
              {
                  name: 'fail-on-warning',
                  setup(build) {
                      build.onEnd(result => {
                          if (result.warnings.length > 0) {
                              throw new Error(
                                  `esbuild reported ${result.warnings.length} warning(s): fix them, none is accepted`,
                              )
                          }
                      })
                  },
              },
          ]
        : [],
}
