// Preloaded by the test scripts (node --import). With TRADERSPOST_STRICT set (the pinned CI entries and `sdk:build`), a warning Node
// raises while the tests run (ExperimentalWarning, DeprecationWarning, MaxListeners, ...) fails the run with the stack that raised it:
// a deprecation is thrown outright, the others set the exit code. Without it nothing changes, so a newer Node cannot block a merge.
if (process.env.TRADERSPOST_STRICT) {
    process.throwDeprecation = true
    process.on('warning', warning => {
        process.stderr.write(
            `Node raised a warning: ${warning.stack ?? warning}\n`,
        )
        process.exitCode = 1
    })
}
