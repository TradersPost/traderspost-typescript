// The built package, imported by its name the way a consumer does: as ESM, as CommonJS, and the types it ships.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const names = [
    'createClient',
    'TradersPostError',
    'AuthenticationError',
    'PermissionDeniedError',
    'NotFoundError',
    'ConflictError',
    'ValidationError',
    'RateLimitError',
    'ServerError',
    'APIConnectionError',
    'APITimeoutError',
    'StreamClosedError',
    'StreamReplacedError',
    'StreamSubscriptionRefusedError',
    'StreamUnavailableError',
    'OrderSide',
    'VERSION',
    'OAuth',
    'OAuthError',
    'TokenSet',
    'parseCallback',
    'newCodeVerifier',
    'codeChallenge',
    'Scope',
]

test('the package imports as ESM and as CommonJS with the same names', async () => {
    const esm = await import('@traderspost/sdk')
    const cjs = require('@traderspost/sdk')

    for (const name of names) {
        assert.ok(name in esm, `${name} is missing from the ESM build`)
        assert.ok(name in cjs, `${name} is missing from the CommonJS build`)
    }

    assert.equal(esm.OrderSide.Buy, 'buy')
    assert.equal(
        typeof (await import('@traderspost/sdk/testing')).fakeClient,
        'function',
    )
    assert.equal(
        typeof require('@traderspost/sdk/testing').fakeClient,
        'function',
    )
    assert.equal(
        typeof esm.createClient({ token: 't' }).strategies.previewEnable,
        'function',
    )
    assert.equal(
        typeof cjs.createClient({ token: 't' }).strategies.listAll,
        'function',
    )
    assert.equal(typeof esm.createClient({ token: 't' }).stream, 'function')
    assert.equal(typeof cjs.createClient({ token: 't' }).stream, 'function')
})

test('nothing generated leaks into the public names', async () => {
    const esm = await import('@traderspost/sdk')

    for (const name of Object.keys(esm)) {
        assert.doesNotMatch(
            name,
            /FromJSON|ToJSON|^instanceOf|Outcome$|Written$|Previewed$|ResponseError|FetchError|^operations$|Api$/,
            `${name} is a generated artifact`,
        )
    }
})

test('the package ships its types for both module systems', () => {
    for (const file of ['index.d.ts', 'index.d.mts', 'index.js', 'index.mjs']) {
        assert.ok(
            existsSync(new URL(`../dist/${file}`, import.meta.url)),
            `dist/${file} is missing`,
        )
    }
})

test('the shipped types resolve for an ESM and a CommonJS consumer under node16 resolution', () => {
    for (const file of ['consumer.mts', 'consumer.cts']) {
        const result = spawnSync(
            process.execPath,
            [
                fileURLToPath(
                    new URL(
                        '../node_modules/typescript/bin/tsc',
                        import.meta.url,
                    ),
                ),
                '--noEmit',
                '--strict',
                '--exactOptionalPropertyTypes',
                '--module',
                'node16',
                '--moduleResolution',
                'node16',
                '--target',
                'es2022',
                '--lib',
                'es2022,dom',
                '--types',
                'node',
                fileURLToPath(new URL(`./consumer/${file}`, import.meta.url)),
            ],
            { encoding: 'utf8' },
        )

        assert.equal(
            result.status,
            0,
            `${file}: ${result.stdout}${result.stderr}`,
        )
    }
})

test('the README shows the examples it names as they are, which CI compiles', async () => {
    const { readFileSync } = await import('node:fs')
    const readme = readFileSync(
        new URL('../README.md', import.meta.url),
        'utf8',
    )

    for (const name of ['another-environment', 'stream-quotes']) {
        const example = readFileSync(
            new URL(`../examples/${name}.ts`, import.meta.url),
            'utf8',
        )

        assert.ok(
            readme.includes('```ts\n' + example.trim() + '\n```'),
            `README.md must contain examples/${name}.ts as a ts block`,
        )
    }

    for (const name of [
        'quickstart',
        'dry-run-order',
        'another-environment',
        'stream-orders',
        'stream-quotes',
    ]) {
        assert.ok(
            readme.includes(`examples/${name}.ts`),
            `README.md must link examples/${name}.ts`,
        )
    }
})
