import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { test } from 'node:test'
import {
    createClient,
    RateLimitError,
    APIConnectionError,
    APITimeoutError,
    AuthorizationRequest,
    ClientMetadataDocument,
    codeChallenge,
    ConfigurationError,
    DEFAULT_AUTHORIZATION_URL,
    InvalidArgumentError,
    newCodeVerifier,
    OAuth,
    OAuthError,
    OAuthErrorCode,
    parseCallback,
    RegisteredClient,
    resourceMetadataUrl,
    Scope,
    SCOPES,
    TokenSet,
    TradersPostError,
    VERSION,
    withMetadata,
    type OAuthConfig,
    type OAuthMetadata,
} from '../src'

// Run from the package directory (npm test): the vectors are a copy of the shared ones, kept in this repository.
const vectors = JSON.parse(readFileSync('test/oauth-vectors.json', 'utf8')) as {
    pkce: { verifier: string; challenge: string }
    scopes: Scope[]
    defaultScopes: Scope[]
    capSeconds: number
    addresses: { cases: { name: string; url: string; ok: boolean }[] }
    lifetimes: {
        cases: {
            name: string
            expiresIn?: unknown
            absent?: boolean
            expect: number | 'now' | 'none' | 'capped'
        }[]
    }
    retryAfter: {
        cases: {
            name: string
            header: string
            expect: number | 'none' | 'capped'
        }[]
    }
    tokens: {
        cases: {
            name: string
            body: Record<string, unknown>
            expect?: {
                accessToken: string
                tokenType: string
                refreshToken: string | null
                scopes: string[]
                expires: 'set' | 'none'
            }
            failure?: string
        }[]
    }
    registrations: {
        cases: {
            name: string
            body: Record<string, unknown>
            expect?: { clientId: string; clientSecret: string | null }
            failure?: string
        }[]
    }
    clientMetadata: {
        cases: {
            name: string
            clientId: string
            clientName: string
            redirectUris: string[]
            ok: boolean
        }[]
    }
    api: {
        operations: Record<string, Record<string, string | null>>
        types: Record<string, Record<string, string | null>>
        errorCodes: string[]
        errorCodeNames: Record<string, Record<string, string>>
        errorFields: Record<string, Record<string, string>>
        tokenSetFields: Record<string, Record<string, string>>
        authorizationRequestFields: Record<string, Record<string, string>>
        registeredClientFields: Record<string, Record<string, string>>
        scopes: Record<string, Record<string, string>>
    }
    basic: {
        clientId: string
        clientSecret: string
        authorization: string
    }
    callbacks: {
        state: string
        issuer: string
        cases: {
            name: string
            url: string
            code?: string
            error?: string
            description?: string
            failure?: 'state' | 'issuer' | 'code'
        }[]
    }
}
const emptyMetadata: OAuthMetadata = {
    issuer: '',
    authorizationEndpoint: '',
    tokenEndpoint: '',
    registrationEndpoint: '',
    scopesSupported: [],
    responseTypesSupported: [],
    grantTypesSupported: [],
    codeChallengeMethodsSupported: [],
    tokenEndpointAuthMethodsSupported: [],
    authorizationResponseIssParameterSupported: false,
    clientIdMetadataDocumentSupported: false,
}
const goodToken =
    '{"access_token":"a1","token_type":"Bearer","expires_in":3600,"refresh_token":"r2","scope":"read:account read:trading"}'

interface Seen {
    method: string
    path: string
    headers: IncomingMessage['headers']
    form: URLSearchParams
    body: string
}

interface Fake {
    url: string
    server: Server
    seen: Seen[]
    status: number
    reply: string
    headers: Record<string, string>
    close(): Promise<void>
}

async function fake(status: number, reply: string): Promise<Fake> {
    const seen: Seen[] = []
    const state = { status, reply, headers: {} as Record<string, string> }
    const server = createServer((request, response) => {
        const chunks: Buffer[] = []

        request.on('data', chunk => chunks.push(chunk))
        request.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8')

            seen.push({
                method: request.method ?? '',
                path: request.url ?? '',
                headers: request.headers,
                form: new URLSearchParams(body),
                body,
            })
            response.writeHead(state.status, {
                'Content-Type': 'application/json',
                ...state.headers,
            })
            response.end(state.reply)
        })
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        server,
        seen,
        get status() {
            return state.status
        },
        set status(value: number) {
            state.status = value
        },
        get reply() {
            return state.reply
        },
        set reply(value: string) {
            state.reply = value
        },
        headers: state.headers,
        close: () =>
            new Promise<void>(resolve => {
                server.closeAllConnections()
                server.close(() => resolve())
            }),
    }
}

async function withFake(
    status: number,
    reply: string,
    body: (server: Fake) => Promise<void>,
): Promise<void> {
    const server = await fake(status, reply)

    try {
        await body(server)
    } finally {
        await server.close()
    }
}

const oauth = (server: Fake, config: Partial<OAuthConfig> = {}) =>
    new OAuth({ clientId: 'app-1', baseUrl: server.url, ...config })

const rejectsWith = async <T extends Error>(
    promise: Promise<unknown>,
    type: new (...args: never[]) => T,
): Promise<T> => {
    try {
        await promise
    } catch (error) {
        assert.ok(error instanceof type, `got ${String(error)}`)

        return error
    }

    assert.fail('it did not fail')
}

test('the code challenge is the one of the RFC 7636 example', async () => {
    assert.equal(
        await codeChallenge(vectors.pkce.verifier),
        vectors.pkce.challenge,
    )
})

test('a code verifier is random and allowed by the standard', () => {
    const first = newCodeVerifier()

    assert.match(first, /^[A-Za-z0-9\-._~]{43}$/)
    assert.notEqual(first, newCodeVerifier())
})

test('the default scopes are the ones of the API', () => {
    assert.deepEqual(Scope.defaults(), vectors.defaultScopes)
    assert.deepEqual([...SCOPES], vectors.scopes)
    assert.deepEqual(
        Object.values(Scope).filter(value => typeof value === 'string'),
        vectors.scopes,
    )
    assert.equal(vectors.scopes.length, 7)
    assert.ok(!Scope.defaults().includes('write:trading:live'))
})

test('an authorization request carries PKCE and a state', async () => {
    const request = await new OAuth({
        clientId: 'app-1',
    }).newAuthorizationRequest({
        redirectUri: 'https://app.example/cb',
        scopes: ['read:account', 'write:trading:live'],
        resource: 'https://api.traderspost.io/',
    })

    assert.ok(request.url.startsWith(`${DEFAULT_AUTHORIZATION_URL}?`))

    const query = new URL(request.url).searchParams

    assert.deepEqual(Object.fromEntries(query), {
        response_type: 'code',
        client_id: 'app-1',
        redirect_uri: 'https://app.example/cb',
        scope: 'read:account write:trading:live',
        state: request.state,
        code_challenge: await codeChallenge(request.codeVerifier),
        code_challenge_method: 'S256',
        resource: 'https://api.traderspost.io/',
    })
    assert.ok(request.state.length >= 32)
    assert.match(request.codeVerifier, /^[A-Za-z0-9\-._~]{43}$/)
})

test('an authorization request without scopes leaves them out', async () => {
    const request = await new OAuth({
        clientId: 'app-1',
    }).newAuthorizationRequest({
        redirectUri: 'https://app.example/cb',
        state: 'mine',
    })
    const query = new URL(request.url).searchParams

    assert.ok(!query.has('scope'))
    assert.equal(query.get('state'), 'mine')
})

test('an authorization request for another server needs its sign-in page', async () => {
    const params = { redirectUri: 'https://app.example/cb' }
    const config = { clientId: 'app-1', baseUrl: 'http://127.0.0.1:9' }

    await rejectsWith(
        new OAuth(config).newAuthorizationRequest(params),
        InvalidArgumentError,
    )

    const request = await new OAuth(
        withMetadata(config, {
            ...emptyMetadata,
            issuer: 'http://127.0.0.1:9',
            authorizationEndpoint: 'http://127.0.0.1:9/oauth/authorize',
            tokenEndpoint: 'http://127.0.0.1:9/oauth/token',
        }),
    ).newAuthorizationRequest(params)

    assert.ok(request.url.startsWith('http://127.0.0.1:9/oauth/authorize?'))
})

for (const c of vectors.callbacks.cases) {
    test(`the redirect is read as the vectors say: ${c.name}`, () => {
        const { state, issuer } = vectors.callbacks

        if (c.code !== undefined) {
            assert.equal(parseCallback(c.url, state, issuer), c.code)

            return
        }

        const refusal = (() => {
            try {
                parseCallback(c.url, state, issuer)
            } catch (error) {
                return error
            }
        })()

        assert.ok(refusal instanceof OAuthError)
        assert.equal(refusal.status, 0)

        if (c.error !== undefined) {
            assert.equal(refusal.code, c.error)
            if (c.description !== undefined) {
                assert.equal(refusal.description, c.description)
            }
        } else {
            assert.equal(
                refusal.code,
                {
                    state: OAuthErrorCode.StateMismatch,
                    issuer: OAuthErrorCode.IssuerMismatch,
                    code: OAuthErrorCode.MissingCode,
                }[c.failure as 'state'],
            )
        }
    })
}

test('a callback needs the state and the issuer to compare with', () => {
    assert.throws(
        () => parseCallback('https://a.example/cb?code=x', '', 'https://api'),
        InvalidArgumentError,
    )
    assert.throws(
        () => parseCallback('https://a.example/cb?code=x&state=s', 's', ''),
        InvalidArgumentError,
    )
})

test('a callback that is not an absolute address is an invalid argument, not a state mismatch', () => {
    for (const url of ['', '/cb?code=x&state=s&iss=i', 'cb?code=x', '//x']) {
        assert.throws(() => parseCallback(url, 's', 'i'), InvalidArgumentError)
    }
})

test('an authorization request needs a client id and a redirect address', async () => {
    await rejectsWith(
        new OAuth({ clientId: '' }).newAuthorizationRequest({
            redirectUri: 'https://a/cb',
        }),
        InvalidArgumentError,
    )
    await rejectsWith(
        new OAuth({ clientId: 'app-1' }).newAuthorizationRequest({
            redirectUri: '',
        }),
        InvalidArgumentError,
    )
})

test('a public app exchanges the code with its client id and the verifier and no secret', async () => {
    await withFake(200, goodToken, async server => {
        const before = Date.now()
        const set = await oauth(server).exchange({
            code: 'c1',
            redirectUri: 'https://app.example/cb',
            codeVerifier: vectors.pkce.verifier,
            resource: 'https://api.traderspost.io/',
        })
        const sent = server.seen[0]

        assert.deepEqual(Object.fromEntries(sent.form), {
            grant_type: 'authorization_code',
            code: 'c1',
            redirect_uri: 'https://app.example/cb',
            code_verifier: vectors.pkce.verifier,
            client_id: 'app-1',
            resource: 'https://api.traderspost.io/',
        })
        assert.equal(sent.headers.authorization, undefined)
        assert.equal(sent.path, '/oauth/token')
        assert.equal(
            sent.headers['content-type'],
            'application/x-www-form-urlencoded',
        )
        assert.equal(sent.headers.accept, 'application/json')
        assert.equal(
            sent.headers['user-agent'],
            `traderspost-typescript/${VERSION}`,
        )
        assert.equal(set.accessToken, 'a1')
        assert.equal(set.refreshToken, 'r2')
        assert.deepEqual(set.scopes, ['read:account', 'read:trading'])
        assert.ok(set.expiresAt!.getTime() >= before + 59 * 60_000)
        assert.equal(set.expired(0), false)
        assert.equal(set.expired(2 * 3600_000), true)
    })
})

test('a confidential app sends its secret in the body or as Basic, never both', async () => {
    await withFake(200, goodToken, async server => {
        const call = {
            code: 'c',
            redirectUri: 'https://a/cb',
            codeVerifier: vectors.pkce.verifier,
        }

        await oauth(server, {
            clientId: 'app 1',
            clientSecret: "s:3cret!'",
        }).exchange(call)
        assert.equal(server.seen[0].form.get('client_secret'), "s:3cret!'")
        assert.equal(server.seen[0].form.get('client_id'), 'app 1')
        assert.equal(server.seen[0].headers.authorization, undefined)

        await oauth(server, {
            clientId: 'app 1',
            clientSecret: "s:3cret!'",
            clientAuth: 'client_secret_basic',
        }).exchange(call)

        const header = server.seen[1].headers.authorization ?? ''

        assert.equal(
            Buffer.from(header.replace('Basic ', ''), 'base64').toString(),
            'app+1:s%3A3cret%21%27',
        )
        assert.ok(!server.seen[1].form.has('client_secret'))
        assert.ok(!server.seen[1].form.has('client_id'))
    })
})

test('the Basic header is the one of the vector', async () => {
    await withFake(200, goodToken, async server => {
        await oauth(server, {
            clientId: vectors.basic.clientId,
            clientSecret: vectors.basic.clientSecret,
            clientAuth: 'client_secret_basic',
        }).refresh({ refreshToken: 'r' })
        assert.equal(
            server.seen[0].headers.authorization,
            vectors.basic.authorization,
        )
    })
})

test('a refresh keeps the old refresh token when the answer has none and can ask for fewer scopes', async () => {
    await withFake(
        200,
        '{"access_token":"a9","token_type":"Bearer","expires_in":60,"scope":"read:account"}',
        async server => {
            const set = await oauth(server).refresh({
                refreshToken: 'r1',
                scopes: ['read:account'],
            })

            assert.deepEqual(Object.fromEntries(server.seen[0].form), {
                grant_type: 'refresh_token',
                refresh_token: 'r1',
                scope: 'read:account',
                client_id: 'app-1',
            })
            assert.equal(set.accessToken, 'a9')
            assert.equal(set.refreshToken, 'r1')
        },
    )
})

test('an error of the token endpoint is an OAuthError with the status, the challenge and the wait', async () => {
    await withFake(
        429,
        '{"error":"temporarily_unavailable","error_description":"Too many requests."}',
        async server => {
            server.headers['Retry-After'] = '7'
            server.headers['WWW-Authenticate'] = 'Basic realm="oauth"'

            const refusal = await rejectsWith(
                oauth(server).refresh({ refreshToken: 'r1' }),
                OAuthError,
            )

            assert.equal(refusal.code, 'temporarily_unavailable')
            assert.equal(refusal.status, 429)
            assert.equal(refusal.retryAfter, 7)
            assert.equal(refusal.retryable, true)
            assert.ok(refusal instanceof TradersPostError)
            assert.equal(refusal.challenge, 'Basic realm="oauth"')
            assert.equal(refusal.description, 'Too many requests.')
            assert.match(refusal.message, /temporarily_unavailable/)
            assert.doesNotMatch(refusal.message, /r1/)
        },
    )
})

test('an answer that is not OAuth is a bad response and no redirect is followed', async () => {
    await withFake(200, goodToken, async target => {
        const redirecting = createServer((_, response) => {
            response.writeHead(307, { Location: `${target.url}/oauth/token` })
            response.end()
        })

        await new Promise<void>(resolve =>
            redirecting.listen(0, '127.0.0.1', resolve),
        )

        try {
            const url = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`
            const refusal = await rejectsWith(
                new OAuth({
                    clientId: 'app-1',
                    clientSecret: 's',
                    baseUrl: url,
                }).refresh({ refreshToken: 'r1' }),
                OAuthError,
            )

            assert.equal(refusal.code, OAuthErrorCode.BadResponse)
            assert.equal(refusal.status, 307)
            assert.equal(
                target.seen.length,
                0,
                'the redirect was followed, with the secret',
            )
        } finally {
            redirecting.closeAllConnections()
            redirecting.close()
        }
    })
})

test('only a 429 is retryable', async () => {
    for (const [status, retryable] of [
        [400, false],
        [401, false],
        [429, true],
        [503, false],
    ] as const) {
        await withFake(status, '{"error":"x"}', async server => {
            const refusal = await rejectsWith(
                oauth(server).refresh({ refreshToken: 'r1' }),
                OAuthError,
            )

            assert.equal(refusal.retryable, retryable, String(status))
        })
    }
})

test('Retry-After is read as seconds, as a date, and never past ten years', async () => {
    const inFiveMinutes = new Date(Date.now() + 300_000).toUTCString()
    const cases: [string, (seconds: number | undefined) => boolean][] = [
        ['7', seconds => seconds === 7],
        [inFiveMinutes, seconds => seconds !== undefined && seconds > 290],
        ['1e30', seconds => seconds === 315_360_000],
        ['9223372036854775807', seconds => seconds === 315_360_000],
        ['Infinity', seconds => seconds === 315_360_000],
        ['-5', seconds => seconds === undefined],
        ['soon', seconds => seconds === undefined],
    ]

    for (const [header, check] of cases) {
        await withFake(
            429,
            '{"error":"temporarily_unavailable"}',
            async server => {
                server.headers['Retry-After'] = header

                const refusal = await rejectsWith(
                    oauth(server).refresh({ refreshToken: 'r1' }),
                    OAuthError,
                )

                assert.ok(
                    check(refusal.retryAfter),
                    `${header}: ${refusal.retryAfter}`,
                )
            },
        )
    }
})

test('answers that are not the OAuth JSON are a bad response', async () => {
    const cases: [string, number, string][] = [
        ['a 500 with an HTML body', 500, '<html>oops</html>'],
        ['a 200 with text', 200, 'not json'],
        ['a 200 with an array', 200, '[]'],
        ['a token answer with no access_token', 200, '{"token_type":"Bearer"}'],
        [
            'a token answer with an empty access_token',
            200,
            '{"access_token":""}',
        ],
        [
            'a body past 1 MiB',
            200,
            `{"access_token":"a","scope":"${'x'.repeat(1 << 20)}"}`,
        ],
    ]

    for (const [name, status, body] of cases) {
        await withFake(status, body, async server => {
            const refusal = await rejectsWith(
                oauth(server).refresh({ refreshToken: 'r1' }),
                OAuthError,
            )

            assert.equal(refusal.code, OAuthErrorCode.BadResponse, name)
            assert.equal(refusal.status, status, name)
        })
    }
})

test('a token answer with odd secondary fields still gives the tokens', async () => {
    const bodies = [
        '{"access_token":"a1","expires_in":"3600","scope":null,"token_type":null}',
        '{"access_token":"a1","expires_in":3600.5,"scope":7,"token_type":5,"refresh_token":[]}',
        '{"access_token":"a1","expires_in":"soon","scope":{},"refresh_token":null}',
        '{"access_token":"a1","token_type":"bearer"}',
    ]

    for (const body of bodies) {
        await withFake(200, body, async server => {
            const set = await oauth(server).refresh({ refreshToken: 'r1' })

            assert.equal(set.accessToken, 'a1', body)
            assert.equal(set.refreshToken, 'r1', body)
            assert.equal(
                set.tokenType,
                body.includes('"bearer"') ? 'bearer' : 'Bearer',
                body,
            )
        })
    }

    await withFake(
        200,
        '{"access_token":"a1","expires_in":"3600","scope":null,"token_type":null}',
        async server => {
            const set = await oauth(server).refresh({ refreshToken: 'r1' })

            assert.deepEqual(set.scopes, [])
            assert.ok(set.expiresAt!.getTime() > Date.now() + 3_500_000)
        },
    )
})

test('a token type other than bearer is a bad response', async () => {
    await withFake(
        200,
        '{"access_token":"a1","token_type":"mac"}',
        async server => {
            const refusal = await rejectsWith(
                oauth(server).refresh({ refreshToken: 'r1' }),
                OAuthError,
            )

            assert.equal(refusal.code, OAuthErrorCode.BadResponse)
        },
    )
})

test('a hostile or odd expires_in is clamped or means no expiry', async () => {
    const cases: [string, (at: Date | undefined) => boolean][] = [
        ['1e30', at => at !== undefined && at.getTime() < Date.now() + 3.2e11],
        [
            '9223372036854775807',
            at => at !== undefined && at.getTime() > Date.now() + 3.1e11,
        ],
        ['-5', at => at !== undefined && at.getTime() <= Date.now()],
        ['0', at => at !== undefined && at.getTime() <= Date.now()],
        ['"-Infinity"', at => at !== undefined && at.getTime() <= Date.now()],
        ['"soon"', at => at === undefined],
        ['"NaN"', at => at === undefined],
        ['null', at => at === undefined],
        ['"3600"', at => at !== undefined],
    ]

    for (const [expires, check] of cases) {
        await withFake(
            200,
            `{"access_token":"a1","expires_in":${expires}}`,
            async server => {
                const set = await oauth(server).refresh({ refreshToken: 'r' })

                assert.ok(check(set.expiresAt), expires)
            },
        )
    }
})

test('a JSON success answer that is not an object is a bad response', async () => {
    for (const body of ['null', '[]', '"x"', '7']) {
        await withFake(200, body, async server => {
            const refusal = await rejectsWith(
                oauth(server).refresh({ refreshToken: 'r1' }),
                OAuthError,
            )

            assert.equal(refusal.code, OAuthErrorCode.BadResponse, body)
        })
    }
})

test('a non-JSON success answer is a bad response', async () => {
    await withFake(200, '<html>', async server => {
        const refusal = await rejectsWith(oauth(server).discover(), OAuthError)

        assert.equal(refusal.code, OAuthErrorCode.BadResponse)
        assert.equal(refusal.status, 200)
    })
})

test('a connection failure is the clients error, not an OAuthError', async () => {
    const error = await rejectsWith(
        new OAuth({
            clientId: 'app-1',
            baseUrl: 'http://127.0.0.1:1',
        }).discover(),
        APIConnectionError,
    )

    assert.ok(!(error instanceof OAuthError))
})

test('a stalled answer is a timeout error', async () => {
    const stalled = createServer(() => undefined)

    await new Promise<void>(resolve => stalled.listen(0, '127.0.0.1', resolve))

    try {
        await rejectsWith(
            new OAuth({
                clientId: 'app-1',
                timeout: 100,
                baseUrl: `http://127.0.0.1:${(stalled.address() as AddressInfo).port}`,
            }).discover(),
            APITimeoutError,
        )
    } finally {
        stalled.closeAllConnections()
        stalled.close()
    }
})

test('the arguments of an exchange and a refresh are checked before anything is sent', async () => {
    const o = new OAuth({ clientId: 'app-1', baseUrl: 'http://127.0.0.1:1' })
    const verifier = vectors.pkce.verifier

    await rejectsWith(
        o.exchange({
            code: '',
            redirectUri: 'https://a/cb',
            codeVerifier: verifier,
        }),
        InvalidArgumentError,
    )
    await rejectsWith(
        o.exchange({
            code: 'c',
            redirectUri: 'https://a/cb',
            codeVerifier: 'short',
        }),
        InvalidArgumentError,
    )
    await rejectsWith(o.refresh({ refreshToken: '' }), InvalidArgumentError)
})

test('the configuration is checked when the helpers are made', () => {
    assert.throws(
        () => new OAuth({ clientId: 'a', baseUrl: 'api.example' }),
        ConfigurationError,
    )
    assert.throws(
        () => new OAuth({ clientId: 'a', baseUrl: '' }),
        ConfigurationError,
    )
    assert.throws(
        () => new OAuth({ clientId: 'a', clientAuth: 'client_secret_basic' }),
        ConfigurationError,
    )
    assert.throws(
        () =>
            new OAuth({
                clientId: 'a',
                clientAuth: 'private_key_jwt' as never,
            }),
        ConfigurationError,
    )
})

test('a secret means client_secret_post', async () => {
    await withFake(200, goodToken, async server => {
        await oauth(server, { clientSecret: 's' }).refresh({
            refreshToken: 'r',
        })
        assert.equal(server.seen[0].form.get('client_secret'), 's')
        assert.equal(server.seen[0].form.get('client_id'), 'app-1')
        assert.equal(server.seen[0].headers.authorization, undefined)
    })
})

test('every address is https, and http only for the machine you are on', () => {
    const refused = [
        'http://api.example',
        'ftp://api.example',
        'http://127.0.0.1.example',
        'http://localhost.example',
        'http://app.localhost',
        'http://user:pw@127.0.0.1:1',
        'https://user@api.example',
        'http://evil.example\\@localhost/oauth',
        'https://api.example/a b',
        'https://api.example/\u0000',
        'https://api.example\\x',
    ]

    for (const baseUrl of refused) {
        assert.throws(
            () => new OAuth({ clientId: 'a', baseUrl }),
            ConfigurationError,
            baseUrl,
        )
    }

    for (const field of [
        'authorizationEndpoint',
        'tokenEndpoint',
        'registrationEndpoint',
    ] as const) {
        assert.throws(
            () =>
                new OAuth({
                    clientId: 'a',
                    [field]: 'http://api.example/x',
                }),
            ConfigurationError,
            field,
        )
    }

    for (const baseUrl of [
        'https://api.example',
        'http://localhost:8080',
        'http://127.0.0.1:1',
        'http://[::1]:8080',
    ]) {
        new OAuth({ clientId: 'a', baseUrl })
    }

    for (const field of [
        'issuer',
        'authorizationEndpoint',
        'tokenEndpoint',
        'registrationEndpoint',
    ] as const) {
        assert.throws(
            () =>
                withMetadata(
                    { clientId: 'a' },
                    { ...emptyMetadata, [field]: 'http://api.example/x' },
                ),
            ConfigurationError,
            field,
        )
    }

    withMetadata(
        { clientId: 'a' },
        { ...emptyMetadata, tokenEndpoint: 'http://[::1]:9/token' },
    )
})

test('a metadata address named by a challenge is https too, and nothing is sent', async () => {
    await rejectsWith(
        new OAuth({ clientId: 'a' }).protectedResourceAt(
            'http://api.example/m',
        ),
        InvalidArgumentError,
    )
    await rejectsWith(
        new OAuth({ clientId: 'a' }).protectedResourceAt(
            'https://user:pw@api.example/m',
        ),
        InvalidArgumentError,
    )
})

test('discovery and registration read and send what the standards say', async () => {
    await withFake(200, '', async server => {
        server.reply = `{"issuer":"${server.url}","authorization_endpoint":"https://app.example/oauth/authorize","token_endpoint":"https://api.example/oauth/token","registration_endpoint":"https://api.example/oauth/register","scopes_supported":["read:account"],"authorization_response_iss_parameter_supported":true,"client_id_metadata_document_supported":true}`

        const o = oauth(server)
        const meta = await o.discover()

        assert.equal(
            server.seen[0].path,
            '/.well-known/oauth-authorization-server',
        )
        assert.equal(meta.issuer, server.url)
        assert.equal(
            meta.authorizationEndpoint,
            'https://app.example/oauth/authorize',
        )
        assert.equal(meta.tokenEndpoint, 'https://api.example/oauth/token')
        assert.equal(
            meta.registrationEndpoint,
            'https://api.example/oauth/register',
        )
        assert.deepEqual(meta.scopesSupported, ['read:account'])
        assert.deepEqual(meta.grantTypesSupported, [])
        assert.equal(meta.authorizationResponseIssParameterSupported, true)
        assert.equal(meta.clientIdMetadataDocumentSupported, true)
        assert.equal(server.seen[0].headers.authorization, undefined)

        server.status = 201
        server.reply =
            '{"client_id":"new-1","client_secret":"s3","client_secret_expires_at":0,"redirect_uris":["https://app.example/cb"],"token_endpoint_auth_method":"client_secret_post"}'

        const registered = await o.register({
            name: 'My app',
            redirectUris: ['https://app.example/cb'],
            clientAuth: 'client_secret_post',
        })

        assert.equal(registered.clientId, 'new-1')
        assert.equal(registered.clientSecret, 's3')
        assert.ok(!registered.toString().includes('s3'))
        assert.ok(!inspect(registered).includes('s3'))
        assert.ok(!JSON.stringify(registered).includes('s3'))

        const sent = server.seen[1]

        assert.equal(sent.method, 'POST')
        assert.equal(sent.path, '/oauth/register')
        assert.equal(sent.headers['content-type'], 'application/json')
        assert.deepEqual(JSON.parse(sent.body), {
            redirect_uris: ['https://app.example/cb'],
            token_endpoint_auth_method: 'client_secret_post',
            client_name: 'My app',
        })
        await rejectsWith(
            o.register({ redirectUris: [] }),
            InvalidArgumentError,
        )
        assert.equal(server.seen.length, 2)
        await rejectsWith(
            o.register({
                redirectUris: ['https://a/cb'],
                clientAuth: 'client_secret_basic' as never,
            }),
            InvalidArgumentError,
        )
    })
})

test('a registration without an auth method asks for none, and one with a secret method says so', async () => {
    await withFake(201, '{"client_id":"n"}', async server => {
        await oauth(server).register({ redirectUris: ['https://a/cb'] })
        assert.deepEqual(JSON.parse(server.seen[0].body), {
            redirect_uris: ['https://a/cb'],
            token_endpoint_auth_method: 'none',
        })
    })
})

test('the description of another issuer, or with none, is a bad response', async () => {
    for (const reply of [
        '{"issuer":"https://evil.example","token_endpoint":"https://evil.example/t"}',
        '{"token_endpoint":"https://x.example/t"}',
        '{"issuer":7}',
    ]) {
        await withFake(200, reply, async server => {
            const refusal = await rejectsWith(
                oauth(server).discover(),
                OAuthError,
            )

            assert.equal(refusal.code, OAuthErrorCode.BadResponse, reply)
        })
    }
})

test('the protected resource is read from the default address or the one a challenge names', async () => {
    await withFake(
        200,
        '{"resource":"https://api.example/","authorization_servers":["https://api.example"],"bearer_methods_supported":["header"]}',
        async server => {
            const o = oauth(server)
            const meta = await o.protectedResource()

            assert.equal(meta.authorizationServers[0], 'https://api.example')
            assert.deepEqual(meta.scopesSupported, [])
            assert.deepEqual(meta.bearerMethodsSupported, ['header'])
            assert.equal(meta.resource, 'https://api.example/')
            assert.equal(
                server.seen[0].path,
                '/.well-known/oauth-protected-resource',
            )

            const named = resourceMetadataUrl(
                `Bearer realm="api", error="invalid_token", resource_metadata="${server.url}/custom"`,
            )

            assert.equal(named, `${server.url}/custom`)
            await o.protectedResourceAt(named!)
            assert.equal(server.seen[1].path, '/custom')
            assert.equal(resourceMetadataUrl('Bearer realm="api"'), undefined)
        },
    )
})

test('a client metadata document is validated and written as a public app', () => {
    const fields = {
        clientId: 'https://app.example/oauth/client.json',
        clientName: 'My app',
        redirectUris: ['https://app.example/cb'],
    }
    const decoded = JSON.parse(new ClientMetadataDocument(fields).json())

    assert.equal(decoded.client_id, fields.clientId)
    assert.equal(decoded.client_name, 'My app')
    assert.equal(decoded.token_endpoint_auth_method, 'none')
    assert.deepEqual(decoded.grant_types, [
        'authorization_code',
        'refresh_token',
    ])
    assert.deepEqual(decoded.response_types, ['code'])
    assert.ok(!('client_uri' in decoded))
    assert.ok(!('logo_uri' in decoded))

    const empty = JSON.parse(
        new ClientMetadataDocument({
            ...fields,
            clientUri: '',
            logoUri: '',
        }).json(),
    )

    assert.ok(!('client_uri' in empty))
    assert.ok(!('logo_uri' in empty))

    const full = JSON.parse(
        new ClientMetadataDocument({
            ...fields,
            clientUri: 'https://app.example',
            logoUri: 'https://app.example/logo.png',
        }).json(),
    )

    assert.equal(full.client_uri, 'https://app.example')
    assert.equal(full.logo_uri, 'https://app.example/logo.png')

    // The server accepts a path of just "/", and refuses no path at all.
    assert.equal(
        JSON.parse(
            new ClientMetadataDocument({
                ...fields,
                clientId: 'https://app.example/',
            }).json(),
        ).client_id,
        'https://app.example/',
    )

    for (const bad of [
        { ...fields, clientId: 'http://app.example/c.json' },
        { ...fields, clientId: 'https://app.example' },
        { ...fields, clientId: 'https://app.example/c.json#x' },
        { ...fields, clientId: 'https://app.example/c.json#' },
        { ...fields, clientName: ' ' },
        { ...fields, redirectUris: [] },
        { ...fields, redirectUris: new Array<string>(21).fill('https://a/cb') },
    ]) {
        assert.throws(
            () => new ClientMetadataDocument(bad).json(),
            InvalidArgumentError,
        )
    }
})

const noSecret = (value: unknown, secrets: string[]) => {
    const texts: string[] = [String(value), inspect(value, { depth: 5 })]

    texts.push(JSON.stringify(value) ?? '')

    for (const text of texts) {
        for (const secret of secrets) {
            assert.ok(!text.includes(secret), `${secret} is in ${text}`)
        }
    }
}

test('the tokens are not in the text of a token set', () => {
    const set = new TokenSet({
        accessToken: 'secret-access',
        tokenType: 'Bearer',
        refreshToken: 'secret-refresh',
        scopes: ['read:account'],
    })

    noSecret(set, ['secret-access', 'secret-refresh'])
})

test('the code verifier is readable but not in the text of an authorization request', async () => {
    const request = await new OAuth({
        clientId: 'app-1',
    }).newAuthorizationRequest({
        redirectUri: 'https://app.example/cb',
    })

    assert.ok(request instanceof AuthorizationRequest)
    assert.match(request.codeVerifier, /^[A-Za-z0-9\-._~]{43}$/)
    noSecret(request, [request.codeVerifier])
    assert.equal(JSON.parse(JSON.stringify(request)).state, request.state)
})

test('the secret of an app is not in the text of the helpers, a registered client or an error', async () => {
    const o = new OAuth({
        clientId: 'app-1',
        clientSecret: 'the-client-secret',
        clientAuth: 'client_secret_basic',
    })

    noSecret(o, ['the-client-secret'])
    noSecret(
        new RegisteredClient({
            client_id: 'new-1',
            client_secret: 'registered-secret',
        }),
        ['registered-secret'],
    )

    await withFake(
        400,
        '{"error":"invalid_client","error_description":"bad"}',
        async server => {
            const refusal = await rejectsWith(
                oauth(server, {
                    clientSecret: 'the-client-secret',
                    clientAuth: 'client_secret_basic',
                }).exchange({
                    code: 'the-code',
                    redirectUri: 'https://a/cb',
                    codeVerifier: vectors.pkce.verifier,
                }),
                OAuthError,
            )

            noSecret(refusal, [
                'the-client-secret',
                'the-code',
                vectors.pkce.verifier,
            ])
            assert.ok(!refusal.stack?.includes('the-client-secret'))
        },
    )
})

test('a rebuilt token set answers expired as the one it was', () => {
    const rebuilt = new TokenSet({
        accessToken: 'a',
        tokenType: 'Bearer',
        refreshToken: 'r',
        scopes: ['read:account'],
        expiresAt: new Date(Date.now() + 60_000),
    })

    assert.equal(rebuilt.expired(0), false)
    assert.equal(rebuilt.expired(120_000), true)
    assert.equal(
        new TokenSet({
            accessToken: 'a',
            tokenType: 'Bearer',
            refreshToken: '',
            scopes: [],
        }).expired(1e12),
        false,
    )
})

test('the issuer of the description is the address it was read from, character for character', async () => {
    await withFake(200, '', async server => {
        server.reply = `{"issuer":"${server.url}/"}`

        const refusal = await rejectsWith(oauth(server).discover(), OAuthError)

        assert.equal(refusal.code, OAuthErrorCode.BadResponse)
        assert.match(refusal.description, /exactly/)

        server.reply = `{"issuer":"${server.url}"}`
        assert.equal((await oauth(server).discover()).issuer, server.url)

        // The base URL loses its trailing slashes, and the issuer is compared with what is left.
        assert.equal(
            (await oauth(server, { baseUrl: `${server.url}//` }).discover())
                .issuer,
            server.url,
        )
    })
})

test('a repeated state, issuer or code is refused as that parameter, whatever the vectors say first', () => {
    const base = 'https://app.example/cb'
    const iss = 'https%3A%2F%2Fapi.example'
    const cases: [string, string][] = [
        [`${base}?code=a&state=s&state=s&iss=${iss}`, 'state_mismatch'],
        [`${base}?code=a&state=s&iss=${iss}&iss=${iss}`, 'issuer_mismatch'],
        [`${base}?code=a&code=a&state=s&iss=${iss}`, 'missing_code'],
    ]

    for (const [url, code] of cases) {
        assert.throws(
            () => parseCallback(url, 's', 'https://api.example'),
            (error: unknown) =>
                error instanceof OAuthError && error.code === code,
            url,
        )
    }
})

test('an opaque custom-scheme redirect and an invalid percent escape still give the answer', () => {
    assert.equal(
        parseCallback(
            'com.x:oauth2?code=abc&state=s&iss=https%3A%2F%2Fapi.example',
            's',
            'https://api.example',
        ),
        'abc',
    )
    assert.throws(
        () =>
            parseCallback(
                'https://a.example/cb?error=access_denied&error_description=%zz&state=s&iss=https%3A%2F%2Fapi.example',
                's',
                'https://api.example',
            ),
        (error: unknown) =>
            error instanceof OAuthError && error.code === 'access_denied',
    )
})

test('a timeout is positive, finite and at most an hour', async () => {
    for (const timeout of [0, -1, Number.NaN, Infinity, -Infinity]) {
        assert.throws(
            () => new OAuth({ clientId: 'a', timeout }),
            ConfigurationError,
            String(timeout),
        )
    }

    // A huge one is capped, not refused, and does not fire at once (a 32-bit overflow would).
    await withFake(200, goodToken, async server => {
        const set = await oauth(server, { timeout: 1e12 }).refresh({
            refreshToken: 'r',
        })

        assert.equal(set.accessToken, 'a1')
    })
})

test('an answer of more than 1 MiB is a bad response, not a truncated one', async () => {
    const padding = 'x'.repeat(1 << 20)

    for (const status of [200, 400]) {
        await withFake(
            status,
            `{"access_token":"a1","padding":"${padding}"}`,
            async server => {
                const refusal = await rejectsWith(
                    oauth(server).refresh({ refreshToken: 'r' }),
                    OAuthError,
                )

                assert.equal(refusal.code, OAuthErrorCode.BadResponse)
                assert.equal(refusal.status, status)
            },
        )
    }
})

test('the token type is the one the server wrote, and Bearer when it wrote none', async () => {
    await withFake(
        200,
        '{"access_token":"a1","token_type":"bearer"}',
        async server => {
            assert.equal(
                (await oauth(server).refresh({ refreshToken: 'r' })).tokenType,
                'bearer',
            )
        },
    )
    await withFake(200, '{"access_token":"a1"}', async server => {
        assert.equal(
            (await oauth(server).refresh({ refreshToken: 'r' })).tokenType,
            'Bearer',
        )
    })
})

test('a lifetime of zero or less is expired now, and a margin of any size is safe', async () => {
    for (const expires of ['0', '-30']) {
        await withFake(
            200,
            `{"access_token":"a1","expires_in":${expires}}`,
            async server => {
                const set = await oauth(server).refresh({ refreshToken: 'r' })

                assert.ok(set.expiresAt !== undefined, expires)
                assert.equal(set.expired(0), true, expires)
            },
        )
    }

    const live = new TokenSet({
        accessToken: 'a',
        refreshToken: 'r',
        scopes: [],
        expiresAt: new Date(Date.now() + 60_000),
    })

    assert.equal(live.expired(Infinity), true)
    assert.equal(live.expired(Number.MAX_VALUE), true)
    assert.equal(live.expired(-Infinity), false)
    assert.equal(live.expired(Number.MIN_SAFE_INTEGER), false)
})

test('a blank or missing endpoint of the description keeps the endpoint that was configured', () => {
    const merged = withMetadata(
        {
            clientId: 'a',
            tokenEndpoint: 'https://mine.example/token',
            authorizationEndpoint: 'https://mine.example/authorize',
            registrationEndpoint: 'https://mine.example/register',
        },
        {
            ...emptyMetadata,
            tokenEndpoint: '',
            authorizationEndpoint: 'https://theirs.example/authorize',
        },
    )

    assert.equal(merged.tokenEndpoint, 'https://mine.example/token')
    assert.equal(merged.registrationEndpoint, 'https://mine.example/register')
    assert.equal(
        merged.authorizationEndpoint,
        'https://theirs.example/authorize',
    )
})

test('an address with user information, a backslash, a space or a control character is a configuration error that never repeats it', () => {
    for (const bad of [
        'https://user:secret-pw@api.example',
        'https://secret-user@api.example',
        'http://evil.example\\@localhost/oauth/token',
        'https://api.example/a b',
        'https://api.example/\u0001',
        'https://api.example/\u007f',
        ' https://api.example',
    ]) {
        for (const config of [
            { baseUrl: bad },
            { tokenEndpoint: bad },
            { authorizationEndpoint: bad },
            { registrationEndpoint: bad },
        ]) {
            try {
                new OAuth({ clientId: 'a', ...config })
                assert.fail(`${bad} was accepted`)
            } catch (error) {
                assert.ok(error instanceof ConfigurationError, bad)
                assert.ok(!error.message.includes('secret-'), error.message)
            }
        }

        assert.throws(
            () =>
                withMetadata(
                    { clientId: 'a' },
                    { ...emptyMetadata, tokenEndpoint: bad },
                ),
            ConfigurationError,
            bad,
        )
    }
})

test('a missing or empty refresh token, code or verifier is an invalid argument and nothing is sent', async () => {
    await withFake(200, goodToken, async server => {
        const o = oauth(server)
        const verifier = vectors.pkce.verifier

        for (const refreshToken of [undefined, '', null, 7]) {
            await rejectsWith(
                o.refresh({ refreshToken } as never),
                InvalidArgumentError,
            )
        }

        for (const code of [undefined, '', null]) {
            await rejectsWith(
                o.exchange({
                    code,
                    redirectUri: 'https://a/cb',
                    codeVerifier: verifier,
                } as never),
                InvalidArgumentError,
            )
        }

        await rejectsWith(
            o.exchange({
                code: 'c',
                redirectUri: 'https://a/cb',
                codeVerifier: undefined,
            } as never),
            InvalidArgumentError,
        )
        assert.equal(server.seen.length, 0)
    })
})

test('a token set rebuilt from the four stored fields refreshes', async () => {
    await withFake(200, goodToken, async server => {
        const o = oauth(server)
        const first = await o.refresh({ refreshToken: 'r1' })
        const stored = JSON.stringify({
            accessToken: first.accessToken,
            refreshToken: first.refreshToken,
            scopes: first.scopes,
            expiresAt: first.expiresAt?.toISOString(),
        })
        const kept = JSON.parse(stored) as {
            accessToken: string
            refreshToken: string
            scopes: string[]
            expiresAt: string
        }
        const rebuilt = new TokenSet({
            accessToken: kept.accessToken,
            refreshToken: kept.refreshToken,
            scopes: kept.scopes,
            expiresAt: new Date(kept.expiresAt),
        })

        assert.equal(rebuilt.tokenType, 'Bearer')
        assert.equal(rebuilt.expiresAt?.getTime(), first.expiresAt?.getTime())
        assert.equal(rebuilt.expired(0), false)

        const again = await o.refresh({ refreshToken: rebuilt.refreshToken })

        assert.equal(again.accessToken, 'a1')
        assert.equal(server.seen[1].form.get('refresh_token'), 'r2')
        noSecret(rebuilt, ['r2', 'a1'])
    })
})

test('the lenient decoders keep the registration whatever the type of a secondary field', () => {
    const client = new RegisteredClient({
        client_id: 'new-1',
        client_secret: 'once',
        client_id_issued_at: 1.5,
        client_secret_expires_at: '0',
        client_name: 7,
        redirect_uris: 'x',
        grant_types: [1, 'authorization_code'],
        response_types: {},
        token_endpoint_auth_method: [],
    })

    assert.equal(client.clientId, 'new-1')
    assert.equal(client.clientSecret, 'once')
    assert.equal(client.clientIdIssuedAt, 1.5)
    assert.equal(client.clientSecretExpiresAt, undefined)
    assert.equal(client.clientName, undefined)
    assert.deepEqual(client.redirectUris, [])
    assert.deepEqual(client.grantTypes, ['authorization_code'])
    assert.equal(client.tokenEndpointAuthMethod, undefined)
})

test('a connection failure carries no secret in its chain', async () => {
    const closed = createServer()

    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))

    const baseUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`

    await new Promise<void>(resolve => closed.close(() => resolve()))

    const failure = await rejectsWith(
        new OAuth({
            clientId: 'app-1',
            baseUrl,
            clientSecret: 'the-client-secret',
        }).exchange({
            code: 'the-code',
            redirectUri: 'https://a/cb',
            codeVerifier: vectors.pkce.verifier,
        }),
        APIConnectionError,
    )

    noSecret(failure, ['the-client-secret', 'the-code', vectors.pkce.verifier])
    assert.ok(
        !inspect(failure, { depth: 10 }).includes('the-client-secret'),
        'the chain of causes',
    )
})

test('a client metadata document is refused as the server refuses it', () => {
    const good = {
        clientId: 'https://app.example/oauth/client.json',
        clientName: 'My app',
        redirectUris: ['https://app.example/cb'],
    }
    const refused: Record<string, Partial<typeof good>> = {
        'query': { clientId: 'https://app.example/c.json?x=1' },
        'empty query': { clientId: 'https://app.example/c.json?' },
        'userinfo': { clientId: 'https://user@app.example/c.json' },
        'user and password': { clientId: 'https://u:p@app.example/c.json' },
        'fragment': { clientId: 'https://app.example/c.json#f' },
        'dot segment': { clientId: 'https://app.example/a/./c.json' },
        'dot dot segment': { clientId: 'https://app.example/a/../c.json' },
        'encoded dot segment': {
            clientId: 'https://app.example/a/%2e%2e/c.json',
        },
        'long client id': {
            clientId: `https://app.example/${'a'.repeat(100)}.json`,
        },
        'long name': { clientName: 'n'.repeat(101) },
        'http redirect': { redirectUris: ['http://app.example/cb'] },
        'http subdomain of localhost': {
            redirectUris: ['http://app.localhost/cb'],
        },
        'redirect with user information': {
            redirectUris: ['https://u:p@app.example/cb'],
        },
        'redirect with fragment': {
            redirectUris: ['https://app.example/cb#x'],
        },
        'javascript redirect': { redirectUris: ['javascript:alert(1)'] },
        'scheme without a dot': { redirectUris: ['myapp:/cb'] },
        'no scheme': { redirectUris: ['/cb'] },
        'empty redirect': { redirectUris: [''] },
        'too long redirect': {
            redirectUris: [`https://app.example/${'a'.repeat(2048)}`],
        },
    }

    for (const [name, change] of Object.entries(refused)) {
        assert.throws(
            () => new ClientMetadataDocument({ ...good, ...change }).json(),
            InvalidArgumentError,
            name,
        )
    }

    // The limits are inclusive, loopback http and private-use schemes are allowed.
    const longest = `https://app.example/${'a'.repeat(80)}`

    assert.equal(longest.length, 100)

    for (const accepted of [
        { clientId: longest },
        { clientName: 'n'.repeat(100) },
        {
            redirectUris: [
                'http://localhost:8080/cb',
                'http://127.0.0.1/cb',
                'http://[::1]:9/cb',
                'com.example.app:/oauth2redirect',
                'com.example.app:oauth2',
            ],
        },
    ]) {
        new ClientMetadataDocument({ ...good, ...accepted }).json()
    }
})

test('the source needs no node module and no Buffer, so it runs in a browser, Deno or a worker', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.ts'))
        .sort()

    assert.ok(files.includes('oauth.ts'))

    for (const file of files) {
        const code = readFileSync(`src/${file}`, 'utf8')

        assert.doesNotMatch(
            code,
            /(?:from|import|require)\s*\(?\s*['"]node:/,
            `${file} imports a node: module`,
        )
        assert.doesNotMatch(code, /\bBuffer\b/, `${file} uses Buffer`)
    }
})

test('a token set is printed and serialised without its tokens', () => {
    const set = new TokenSet({
        accessToken: 'secret-access',
        refreshToken: 'secret-refresh',
        scopes: ['read:account'],
        expiresAt: new Date(0),
    })

    assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(set))).sort(), [
        'expiresAt',
        'scopes',
    ])
    noSecret(set, ['secret-access', 'secret-refresh'])
})

// The shared behaviour tables: every SDK drives the same cases from the vectors file, so the nine cannot drift.

const NOT_THE_USERINFO = (url: string): string[] => {
    const userinfo = /^[a-z]+:\/\/([^@/]*)@/i.exec(url)?.[1]

    // The text of the error names localhost in its hint, so only a userinfo with a password is looked for.
    return ['pw', ...(userinfo?.includes(':') === true ? [userinfo] : [])]
}

const assertNoUserinfo = (error: unknown, url: string): void => {
    const message = String((error as Error).message)

    for (const secret of NOT_THE_USERINFO(url)) {
        assert.ok(
            !message.includes(secret),
            `the error repeats ${secret}: ${message}`,
        )
    }
}

const jsonFetch = (status: number, body: string): typeof fetch =>
    (async () =>
        new Response(body, {
            status,
            headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch

test('the addresses table: every address is accepted or refused as a base URL and as each endpoint', async () => {
    assert.ok(vectors.addresses.cases.length > 0)

    for (const { name, url, ok } of vectors.addresses.cases) {
        const fields = [
            'baseUrl',
            'authorizationEndpoint',
            'tokenEndpoint',
            'registrationEndpoint',
        ] as const

        for (const field of fields) {
            const build = () => new OAuth({ clientId: 'a', [field]: url })

            if (ok) {
                build()
            } else {
                try {
                    build()
                } catch (error) {
                    assert.ok(
                        error instanceof ConfigurationError,
                        `${name}: ${field}: ${String(error)}`,
                    )
                    assertNoUserinfo(error, url)

                    continue
                }

                assert.fail(`${name}: ${field} accepted ${url}`)
            }
        }

        const helper = new OAuth({
            clientId: 'a',
            fetch: jsonFetch(200, '{"resource":"r"}'),
        })

        if (ok) {
            await helper.protectedResourceAt(url)
        } else {
            try {
                await helper.protectedResourceAt(url)
            } catch (error) {
                assert.ok(
                    error instanceof InvalidArgumentError,
                    `${name}: protectedResourceAt: ${String(error)}`,
                )
                assertNoUserinfo(error, url)

                continue
            }

            assert.fail(`${name}: protectedResourceAt accepted ${url}`)
        }
    }
})

test('the cap is ten years', () => {
    assert.equal(vectors.capSeconds, 315_360_000)
})

test('the lifetimes table: the expiry a token answer gives', async () => {
    for (const c of vectors.lifetimes.cases) {
        const answer: Record<string, unknown> = { access_token: 'a1' }

        if (c.absent !== true) {
            answer.expires_in = c.expiresIn
        }

        await withFake(200, JSON.stringify(answer), async server => {
            const before = Date.now()
            const set = await oauth(server).exchange({
                code: 'c',
                redirectUri: 'https://app.example/cb',
                codeVerifier: vectors.pkce.verifier,
            })
            const seconds =
                set.expiresAt === undefined
                    ? undefined
                    : (set.expiresAt.getTime() - before) / 1000

            if (c.expect === 'none') {
                assert.equal(set.expiresAt, undefined, c.name)
                assert.equal(set.expired(Number.MAX_VALUE), false, c.name)

                return
            }

            assert.ok(seconds !== undefined, c.name)

            if (c.expect === 'now') {
                assert.equal(set.expired(0), true, c.name)

                return
            }

            const wanted = c.expect === 'capped' ? vectors.capSeconds : c.expect

            assert.ok(Math.abs(seconds - wanted) <= 2, `${c.name}: ${seconds}`)
            assert.equal(set.expired(0), wanted === 0, c.name)
            assert.equal(set.expired((wanted + 10) * 1000), true, c.name)
        })
    }
})

test('the retryAfter table: the wait the OAuth helpers and the main client report', async () => {
    for (const c of vectors.retryAfter.cases) {
        const wanted =
            c.expect === 'none'
                ? undefined
                : c.expect === 'capped'
                  ? vectors.capSeconds
                  : c.expect

        await withFake(
            429,
            '{"error":"temporarily_unavailable"}',
            async server => {
                server.headers['Retry-After'] = c.header

                const refusal = await rejectsWith(
                    oauth(server).refresh({ refreshToken: 'r1' }),
                    OAuthError,
                )

                assert.equal(refusal.retryAfter, wanted, `OAuth: ${c.name}`)
            },
        )

        const client = createClient({
            token: 't',
            fetch: (async () =>
                new Response(
                    '{"type":"about:blank","title":"x","status":429,"code":"rate_limited","detail":"x"}',
                    {
                        status: 429,
                        headers: {
                            'Content-Type': 'application/problem+json',
                            'Retry-After': c.header,
                        },
                    },
                )) as unknown as typeof fetch,
        })
        const limited = await rejectsWith(
            client.strategies.get({
                id: '00000000-0000-4000-8000-000000000000',
            }),
            RateLimitError,
        )

        assert.equal(limited.retryAfter, wanted, `client: ${c.name}`)
    }
})

test('the tokens table: the token endpoint answer, field by field', async () => {
    for (const c of vectors.tokens.cases) {
        await withFake(200, JSON.stringify(c.body), async server => {
            const exchange = oauth(server).exchange({
                code: 'c',
                redirectUri: 'https://app.example/cb',
                codeVerifier: vectors.pkce.verifier,
            })

            if (c.failure !== undefined) {
                const error = await rejectsWith(exchange, OAuthError)

                assert.equal(error.code, c.failure, c.name)

                return
            }

            const set = await exchange
            const expect = c.expect!

            assert.equal(set.accessToken, expect.accessToken, c.name)
            assert.equal(set.tokenType, expect.tokenType, c.name)
            // This SDK spells "no refresh token" as an empty string.
            assert.equal(set.refreshToken, expect.refreshToken ?? '', c.name)
            assert.deepEqual(set.scopes, expect.scopes, c.name)
            assert.equal(
                set.expiresAt !== undefined,
                expect.expires === 'set',
                c.name,
            )
        })
    }
})

test('the registrations table: the registration endpoint answer', async () => {
    for (const c of vectors.registrations.cases) {
        await withFake(201, JSON.stringify(c.body), async server => {
            const registration = oauth(server).register({
                redirectUris: ['https://app.example/cb'],
            })

            if (c.failure !== undefined) {
                const error = await rejectsWith(registration, OAuthError)

                assert.equal(error.code, c.failure, c.name)

                return
            }

            const client = await registration

            assert.equal(client.clientId, c.expect!.clientId, c.name)
            assert.equal(
                client.clientSecret ?? null,
                c.expect!.clientSecret,
                c.name,
            )
        })
    }
})

test('the clientMetadata table: a document is produced or refused as the server refuses it', () => {
    for (const c of vectors.clientMetadata.cases) {
        const document = new ClientMetadataDocument({
            clientId: c.clientId,
            clientName: c.clientName,
            redirectUris: c.redirectUris,
        })

        if (c.ok) {
            const json = JSON.parse(document.json()) as Record<string, unknown>

            assert.equal(json.client_id, c.clientId, c.name)
        } else {
            assert.throws(() => document.json(), InvalidArgumentError, c.name)
        }
    }
})

test('the api manifest: every public name of this language exists, and the test mirrors the manifest', () => {
    const api = vectors.api
    const language = (entry: Record<string, string | null>) => entry.typescript

    // A literal mirror of the manifest for this language: a manifest edit forces an edit here.
    const operations: Record<string, string> = {
        'construct': 'OAuth',
        'withMetadata': 'withMetadata',
        'discover': 'discover',
        'protectedResource': 'protectedResource',
        'protectedResourceAt': 'protectedResourceAt',
        'resourceMetadataUrl': 'resourceMetadataUrl',
        'newCodeVerifier': 'newCodeVerifier',
        'codeChallenge': 'codeChallenge',
        'newAuthorizationRequest': 'newAuthorizationRequest',
        'parseCallback': 'parseCallback',
        'exchange': 'exchange',
        'refresh': 'refresh',
        'register': 'register',
        'clientMetadataDocumentJson': 'json',
        'defaultScopes': 'defaults',
        'tokenSet.expired': 'expired',
    }
    const types: Record<string, string | null> = {
        oauth: 'OAuth',
        asyncOauth: null,
        config: 'OAuthConfig',
        error: 'OAuthError',
        oauthMetadata: 'OAuthMetadata',
        protectedResourceMetadata: 'ProtectedResourceMetadata',
        registeredClient: 'RegisteredClient',
        clientMetadataDocument: 'ClientMetadataDocument',
        authorizationRequest: 'AuthorizationRequest',
        tokenSet: 'TokenSet',
        scope: 'Scope',
        clientAuthMethod: 'ClientAuthMethod',
    }

    assert.deepEqual(
        Object.fromEntries(
            Object.entries(api.operations).map(([name, entry]) => [
                name,
                language(entry),
            ]),
        ),
        operations,
    )
    assert.deepEqual(
        Object.fromEntries(
            Object.entries(api.types).map(([name, entry]) => [
                name,
                entry.typescript,
            ]),
        ),
        types,
    )

    // Where each operation lives: a function of the package, or a method of one of its classes.
    const owners: Record<string, unknown> = {
        'construct': { OAuth },
        'withMetadata': { withMetadata },
        'discover': OAuth.prototype,
        'protectedResource': OAuth.prototype,
        'protectedResourceAt': OAuth.prototype,
        'resourceMetadataUrl': { resourceMetadataUrl },
        'newCodeVerifier': { newCodeVerifier },
        'codeChallenge': { codeChallenge },
        'newAuthorizationRequest': OAuth.prototype,
        'parseCallback': { parseCallback },
        'exchange': OAuth.prototype,
        'refresh': OAuth.prototype,
        'register': OAuth.prototype,
        'clientMetadataDocumentJson': ClientMetadataDocument.prototype,
        'defaultScopes': Scope,
        'tokenSet.expired': TokenSet.prototype,
    }

    for (const [name, member] of Object.entries(operations)) {
        const owner = owners[name] as Record<string, unknown>

        assert.equal(typeof owner[member], 'function', `operation ${name}`)
    }

    // The types that exist at run time are exported; the interfaces and aliases are compiled by the imports above.
    const runtime: Record<string, unknown> = {
        OAuth,
        OAuthError,
        RegisteredClient,
        ClientMetadataDocument,
        AuthorizationRequest,
        TokenSet,
        Scope,
    }

    for (const [name, entry] of Object.entries(types)) {
        if (entry !== null && entry in runtime) {
            assert.ok(runtime[entry], `type ${name}`)
        }
    }

    // The four codes, as values and as the members that spell them.
    assert.deepEqual(api.errorCodes, [
        'state_mismatch',
        'issuer_mismatch',
        'missing_code',
        'bad_response',
    ])
    assert.deepEqual(
        Object.keys(api.errorCodeNames).sort(),
        [...api.errorCodes].sort(),
    )

    for (const code of api.errorCodes) {
        const member = api.errorCodeNames[code].typescript

        assert.equal(
            (OAuthErrorCode as Record<string, string>)[member],
            code,
            code,
        )
    }

    assert.deepEqual(
        Object.values(OAuthErrorCode).sort(),
        [...api.errorCodes].sort(),
    )

    const error = new OAuthError({
        code: 'bad_response',
        description: 'd',
        status: 400,
        retryAfter: 1,
        challenge: 'c',
    })

    for (const { typescript: field } of Object.values(api.errorFields)) {
        assert.ok(field in error, `error field ${field}`)
    }

    const set = new TokenSet({
        accessToken: 'a',
        refreshToken: 'r',
        scopes: [],
    })

    for (const { typescript: field } of Object.values(api.tokenSetFields)) {
        assert.ok(field in set, `token set field ${field}`)
    }

    const request = new AuthorizationRequest({
        url: 'https://a.example/x',
        state: 's',
        codeVerifier: 'v',
    })

    for (const { typescript: field } of Object.values(
        api.authorizationRequestFields,
    )) {
        assert.ok(field in request, `authorization request field ${field}`)
    }

    const registered = new RegisteredClient({ client_id: 'c' })

    for (const { typescript: field } of Object.values(
        api.registeredClientFields,
    )) {
        assert.ok(field in registered, `registered client field ${field}`)
    }

    for (const [value, names] of Object.entries(api.scopes)) {
        const member = names.typescript

        if (member === 'defaults') {
            assert.deepEqual(Scope.defaults(), vectors.defaultScopes)

            continue
        }

        assert.equal((Scope as Record<string, unknown>)[member], value, member)
    }
})

test('register and discover need no clientId; the calls that do say so', async () => {
    await withFake(201, '{"client_id":"new-app"}', async server => {
        const helpers = new OAuth({ baseUrl: server.url })
        const app = await helpers.register({
            redirectUris: ['http://127.0.0.1/callback'],
        })

        assert.equal(app.clientId, 'new-app')
        await rejectsWith(
            helpers.refresh({ refreshToken: 'r' }),
            InvalidArgumentError,
        )
        await rejectsWith(
            helpers.exchange({
                code: 'c',
                redirectUri: 'http://127.0.0.1/callback',
                codeVerifier: 'a'.repeat(43),
            }),
            InvalidArgumentError,
        )
        assert.equal(server.seen.length, 1)
    })
})

test('a base URL with a query or a fragment is a configuration error', () => {
    for (const baseUrl of [
        'https://api.example?x=1',
        'https://api.example#f',
        'https://api.example/?',
    ]) {
        assert.throws(
            () => new OAuth({ clientId: 'a', baseUrl }),
            ConfigurationError,
            baseUrl,
        )
    }
})

test('the global fetch is called on the global object, as a browser requires', async () => {
    const original = globalThis.fetch
    let called: unknown

    globalThis.fetch = async function (this: unknown) {
        called = this

        return new Response('{}', { status: 500 })
    } as typeof fetch

    try {
        await new OAuth({ clientId: 'a' }).discover().catch(() => undefined)
    } finally {
        globalThis.fetch = original
    }

    assert.equal(called, globalThis)
})

test('an error of a successful token or registration answer says the body was left out and repeats none of it', async () => {
    const oauth = (body: string) =>
        new OAuth({
            clientId: 'app-1',
            fetch: (async () =>
                new Response(body, {
                    status: 200,
                })) as unknown as typeof fetch,
        })

    for (const body of [
        '<html>s3cret</html>',
        '["s3cret"]',
        '{"token_type":"s3cret"}',
        '{"access_token":"a","token_type":"s3cret"}',
    ]) {
        for (const call of [
            () => oauth(body).refresh({ refreshToken: 'r' }),
            () =>
                oauth(body).register({
                    redirectUris: ['https://app.example/callback'],
                }),
        ]) {
            const error = await call().then(
                () => undefined,
                (thrown: unknown) => thrown,
            )
            assert.ok(error instanceof OAuthError, String(error))
            assert.match(error.message, /body was left out/)
            assert.doesNotMatch(inspect(error, { depth: 9 }), /s3cret/)
        }
    }
})

test('an OAuth request whose signal is already aborted is not handed to a fetch that ignores the signal', async () => {
    let sends = 0
    const oauth = new OAuth({
        clientId: 'app-1',
        fetch: (async () => {
            sends++

            return new Response('{"access_token":"a"}')
        }) as unknown as typeof fetch,
    })
    const refused = { name: 'AbortError' }
    const aborted = AbortSignal.abort()

    await assert.rejects(oauth.refresh({ refreshToken: 'r' }, aborted), refused)
    await assert.rejects(
        oauth.exchange(
            {
                code: 'c',
                redirectUri: 'https://app.example/callback',
                codeVerifier: newCodeVerifier(),
            },
            aborted,
        ),
        refused,
    )
    await assert.rejects(oauth.discover(aborted), refused)

    // Aborted while the body of the request is still being read.
    const caller = new AbortController()
    const refreshing = oauth.refresh({ refreshToken: 'r' }, caller.signal)

    caller.abort()

    await assert.rejects(refreshing, refused)
    assert.equal(sends, 0)
})

test('a late answer to an OAuth request without a web body does not crash', async () => {
    for (const answer of [{ status: 200, body: {} }, undefined]) {
        const oauth = new OAuth({
            clientId: 'app-1',
            timeout: 5,
            fetch: (async () => {
                await new Promise(resolve => setTimeout(resolve, 30))

                return answer
            }) as unknown as typeof fetch,
        })

        await assert.rejects(oauth.refresh({ refreshToken: 'r' }), {
            name: 'APITimeoutError',
        })
        // An unhandled rejection from the late answer would fail this test.
        await new Promise(resolve => setTimeout(resolve, 60))
    }
})

test('withMetadata keeps what a config class has on its prototype', () => {
    class Config {
        get clientId() {
            return 'app-1'
        }
        get baseUrl() {
            return 'https://mine.example'
        }
    }

    const config = withMetadata(new Config(), {
        issuer: 'https://mine.example',
        authorizationEndpoint: '',
        tokenEndpoint: 'https://mine.example/token',
        registrationEndpoint: '',
        scopesSupported: [],
    } as unknown as OAuthMetadata)

    assert.equal(config.clientId, 'app-1')
    assert.equal(config.baseUrl, 'https://mine.example')
})

const TOKENS = '{"access_token":"a","refresh_token":"r2","client_id":"c"}'

/** A token endpoint that sends `body` and then breaks the connection, or stalls, before the announced end of the answer. */
async function breaking(
    body: string,
    how: 'fin' | 'rst' | 'stall',
    status = 200,
): Promise<{ url: string; accepted: string[]; close: () => void }> {
    const accepted: string[] = []
    const server = createServer((request, response) => {
        accepted.push(String(request.headers['accept-encoding']))
        request.resume().on('end', () => {
            response.writeHead(status, {
                'Content-Type': 'application/json',
                'Content-Length': '999',
            })
            response.write(body)

            if (how !== 'stall') {
                setTimeout(
                    () =>
                        how === 'fin'
                            ? request.socket.end()
                            : request.socket.resetAndDestroy(),
                    50,
                )
            }
        })
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        accepted,
        close: () => {
            server.closeAllConnections()
            server.close()
        },
    }
}

test('a whole token answer is kept when the connection then breaks or stalls; a cut one is not', async t => {
    for (const how of ['fin', 'rst', 'stall'] as const) {
        for (const [body, whole] of [
            [TOKENS, true],
            [TOKENS.slice(0, -1), false],
        ] as const) {
            const server = await breaking(body, how)
            t.after(server.close)
            const oauth = new OAuth({
                clientId: 'app-1',
                baseUrl: server.url,
                timeout: 300,
            })
            const calls = [
                () => oauth.refresh({ refreshToken: 'r' }),
                () =>
                    oauth.exchange({
                        code: 'c',
                        redirectUri: 'https://app.example/callback',
                        codeVerifier: newCodeVerifier(),
                    }),
                () =>
                    oauth.register({
                        redirectUris: ['https://app.example/callback'],
                    }),
            ]

            // At once: each of them waits out the timeout where the answer stalls.
            await Promise.all(
                calls.map(call =>
                    whole
                        ? assert.doesNotReject(call(), how)
                        : assert.rejects(
                              call(),
                              {
                                  name:
                                      how === 'stall'
                                          ? 'APITimeoutError'
                                          : 'APIConnectionError',
                              },
                              how,
                          ),
                ),
            )

            assert.deepEqual(new Set(server.accepted), new Set(['identity']))
            server.close()
        }
    }
})

test('an error answer of the token endpoint that breaks keeps its status', async t => {
    const server = await breaking('{"error":"invalid_', 'fin', 400)
    t.after(server.close)

    await assert.rejects(
        new OAuth({ clientId: 'app-1', baseUrl: server.url }).refresh({
            refreshToken: 'r',
        }),
        { name: 'OAuthError', status: 400 },
    )
})
