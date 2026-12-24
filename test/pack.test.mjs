// What a customer gets: the tarball `npm pack` makes, installed into an empty project and used by its package name only. This is
// what catches a file the build emits but `files` leaves out (the shared `operations.gen-*.d.ts` chunk the entry types import).
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
    cpSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, posix } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsc = join(root, 'node_modules/typescript/bin/tsc')
let work
let project
let packed
let fromSource

function run(command, args, cwd) {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8' })

    assert.equal(
        result.status,
        0,
        `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`,
    )

    return result.stdout
}

/** As `run`, without holding up what else is running; the failure is thrown to who awaits it. */
function start(command, args, cwd) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd })
        let stdout = ''
        let output = ''

        child.stdout.setEncoding('utf8').on('data', data => {
            stdout += data
            output += data
        })
        child.stderr.setEncoding('utf8').on('data', data => (output += data))
        child.on('error', reject)
        child.on('close', status =>
            status === 0
                ? resolve(stdout)
                : reject(new Error(`${command} ${args.join(' ')}\n${output}`)),
        )
    })
}

// Installs the package from its source folder, for the last test. It runs beside `npm pack`, because each of the two is a full build.
async function installFromSource() {
    const source = join(work, 'source')
    const consumer = join(work, 'from-source')
    const leave = new Set(['node_modules', 'dist', '.test-dist'])

    cpSync(root, source, {
        recursive: true,
        filter: path => !leave.has(basename(path)),
    })
    mkdirSync(consumer)
    writeFileSync(
        join(consumer, 'package.json'),
        '{"name":"from-source","private":true}',
    )
    await start('npm', ['ci', '--no-audit', '--no-fund', '--silent'], source)
    await start(
        'npm',
        ['install', '--no-audit', '--no-fund', '--silent', source],
        consumer,
    )

    return consumer
}

before(async () => {
    work = mkdtempSync(join(tmpdir(), 'tp-sdk-pack-'))
    project = join(work, 'consumer')
    mkdirSync(project)

    const packing = start(
        'npm',
        ['pack', '--json', '--silent', '--pack-destination', work],
        root,
    )
    fromSource = installFromSource()
    // The last test reports a failure of it: until then it must not count as unhandled.
    fromSource.catch(() => undefined)

    // npm 11 answers with a list, npm 12 with an object keyed by package name.
    const [info] = Object.values(JSON.parse(await packing))

    packed = info.files.map(file => file.path)
    writeFileSync(
        join(project, 'package.json'),
        '{"name":"consumer","private":true}',
    )
    // The package has no dependencies, so this needs no network.
    run(
        'npm',
        [
            'install',
            '--offline',
            '--no-audit',
            '--no-fund',
            '--silent',
            join(work, info.filename),
        ],
        project,
    )
})

after(async () => {
    // It may still be writing there, when only some tests were run.
    await fromSource?.catch(() => undefined)
    rmSync(work, { recursive: true, force: true })
})

test('every file the shipped files import is in the tarball', () => {
    const specifier =
        /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g
    const missing = []

    for (const file of packed.filter(path =>
        /^dist\/.+\.(?:m?js|d\.m?ts)$/.test(path),
    )) {
        for (const [, target] of readFileSync(
            join(project, 'node_modules/@traderspost/sdk', file),
            'utf8',
        ).matchAll(specifier)) {
            const base = posix.normalize(posix.join(dirname(file), target))
            // A declaration names its sibling as `./x.js` (or `.mjs`), which TypeScript reads as `./x.d.ts` (`./x.d.mts`).
            const stem = base.replace(/\.m?js$/, '')
            const candidates = [
                base,
                `${base}.js`,
                `${base}.mjs`,
                `${stem}.d.ts`,
                `${stem}.d.mts`,
                `${base}/index.js`,
            ]

            if (!candidates.some(candidate => packed.includes(candidate))) {
                missing.push(`${file} imports ${target}`)
            }
        }
    }

    assert.deepEqual(missing, [])
})

test('the tarball holds the entry points and every declaration chunk the build emits, and no source or test', () => {
    for (const file of [
        'dist/index.js',
        'dist/index.mjs',
        'dist/index.d.ts',
        'dist/index.d.mts',
        'dist/testing.js',
        'dist/testing.d.mts',
    ]) {
        assert.ok(packed.includes(file), `${file} is not in the tarball`)
    }

    const built = spawnSync('ls', [join(root, 'dist')], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter(name => /\.(?:m?js|d\.m?ts)$/.test(name))

    for (const name of built) {
        assert.ok(
            packed.includes(`dist/${name}`),
            `dist/${name} is built but not shipped`,
        )
    }

    assert.deepEqual(
        packed.filter(path =>
            /^(?:src|test|generated|examples|dist\/(?:src|test|generated|examples))\//.test(
                path,
            ),
        ),
        [],
    )
})

test('the installed package type-checks for an ESM and a CommonJS consumer by its package name, in strict mode', () => {
    const usage = `import { createClient, OrderSide, TradersPostError } from '@traderspost/sdk'
import type { Order, StreamEvent, TradersPostClient } from '@traderspost/sdk'
import { fakeClient } from '@traderspost/sdk/testing'

const client: TradersPostClient = createClient({ token: 't' })
const side: OrderSide = OrderSide.Buy

export async function place(): Promise<Order['status']> {
    const placed = await client.orders.create({ id: 'a', body: { symbol: 'AAPL', side, orderType: 'market', quantity: '1' } })

    return placed.order.status
}

export function describe(event: StreamEvent): string {
    return event.type
}

export const fake = fakeClient
export const isError = (error: unknown): boolean => error instanceof TradersPostError
`

    for (const file of ['usage.mts', 'usage.cts']) {
        writeFileSync(join(project, file), usage)
    }

    run(
        process.execPath,
        [
            tsc,
            '--noEmit',
            '--strict',
            '--exactOptionalPropertyTypes',
            '--noUncheckedIndexedAccess',
            '--module',
            'node16',
            '--moduleResolution',
            'node16',
            '--target',
            'es2022',
            '--lib',
            'es2022,dom',
            'usage.mts',
            'usage.cts',
        ],
        project,
    )
})

test('the installed package imports as ESM and requires as CommonJS', () => {
    run(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            "import { createClient, VERSION } from '@traderspost/sdk'; import { fakeClient } from '@traderspost/sdk/testing'; if (typeof createClient !== 'function' || typeof fakeClient !== 'function' || !VERSION) process.exit(1)",
        ],
        project,
    )
    run(
        process.execPath,
        [
            '-e',
            "const { createClient, VERSION } = require('@traderspost/sdk'); const { fakeClient } = require('@traderspost/sdk/testing'); if (typeof createClient !== 'function' || typeof fakeClient !== 'function' || !VERSION) process.exit(1)",
        ],
        project,
    )
})

// The source ships no `dist/`: `npm ci` in the folder builds it (`prepare`), as the README says, since npm 12 does not run a dependency's
// scripts. The build tools come from the registry or npm's cache.
test('a source folder built with npm ci installs as a package that can be imported', async () => {
    const consumer = await fromSource

    run(process.execPath, ['-e', "require('@traderspost/sdk')"], consumer)
    run(
        process.execPath,
        ['--input-type=module', '-e', "await import('@traderspost/sdk')"],
        consumer,
    )
})
