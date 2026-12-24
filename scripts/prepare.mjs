// npm runs this (`prepare`) where there is source and no built `dist/`: `npm ci` in a checkout, and an install from a git URL. npm 11
// and older also run it for a folder install (`npm install ../sdk`); npm 12 blocks it there, so the README says to run `npm ci` in the
// folder first. A folder install does not install the folder's own dependencies, so the build tools are installed from the lock file
// when they are missing. A release from the npm registry ships `dist/` and never runs this.
import { execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
// What the nested npm says goes to stderr: `npm pack --json` answers on stdout.
const run = command => execSync(command, { cwd: root, stdio: ['ignore', 2, 2] })

// The outer npm tells its scripts where it is installing; the nested one must install here.
for (const name of Object.keys(process.env)) {
    if (
        /^npm_config_(local_prefix|prefix|global|save|package_lock_only|dry_run|workspaces?|include|omit)$/i.test(
            name,
        )
    ) {
        delete process.env[name]
    }
}

if (
    !existsSync(new URL('../node_modules/tsup/package.json', import.meta.url))
) {
    run('npm ci --ignore-scripts --include=dev --no-audit --no-fund')
}

run('npm run build')
