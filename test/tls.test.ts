// Private certificates: a development stack with its own certificate authority. A throwaway CA and a server certificate for
// `localhost` are made here with `openssl`; nothing leaves the machine. What is proved:
//   * the REST client and the default WebSocket trust the CA through NODE_EXTRA_CA_CERTS (a process-wide setting, read when node
//     starts, so these run in a child process), and refuse a server certificate of a CA nobody trusts;
//   * the stream socket trusts it per client with `webSocket: WS` (the `ws` package) and `webSocketOptions: { ca }`.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttps, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { WebSocket as WS, WebSocketServer } from 'ws'
import { createClient, type WebSocketConstructor } from '../src'

let work: string
let ca: string
let strangerCa: string
let cert: string
let key: string

function openssl(...args: string[]): void {
    execFileSync('openssl', args, { cwd: work, stdio: 'pipe' })
}

function authority(name: string): void {
    openssl('genrsa', '-out', `${name}.key`, '2048')
    openssl(
        'req',
        '-x509',
        '-new',
        '-nodes',
        '-key',
        `${name}.key`,
        '-sha256',
        '-days',
        '2',
        '-subj',
        `/CN=Throwaway ${name}`,
        '-out',
        `${name}.pem`,
    )
}

before(() => {
    work = mkdtempSync(join(tmpdir(), 'tp-sdk-tls-'))
    authority('ca')
    authority('stranger')
    openssl('genrsa', '-out', 'server.key', '2048')
    openssl(
        'req',
        '-new',
        '-key',
        'server.key',
        '-subj',
        '/CN=localhost',
        '-out',
        'server.csr',
    )
    writeFileSync(
        join(work, 'san.cnf'),
        'subjectAltName=DNS:localhost,IP:127.0.0.1\n',
    )
    openssl(
        'x509',
        '-req',
        '-in',
        'server.csr',
        '-CA',
        'ca.pem',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-days',
        '2',
        '-sha256',
        '-extfile',
        'san.cnf',
        '-out',
        'server.pem',
    )
    ca = join(work, 'ca.pem')
    strangerCa = join(work, 'stranger.pem')
    cert = readFileSync(join(work, 'server.pem'), 'utf8')
    key = readFileSync(join(work, 'server.key'), 'utf8')
})

after(() => rmSync(work, { recursive: true, force: true }))

async function secureServer(): Promise<{
    server: Server
    port: number
    wss: WebSocketServer
}> {
    const server = createHttps({ cert, key }, (request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
            JSON.stringify({
                data: [{ id: 's1', name: 'Over TLS' }],
                pagination: { limit: 1, has_more: false, next_cursor: null },
            }),
        )
    })
    const wss = new WebSocketServer({ server })

    wss.on('connection', socket => {
        socket.send(
            JSON.stringify({
                type: 'hello',
                ts: 't',
                protocol: 'traderspost.stream.v1',
                session_id: 'ses_tls',
                expires_at: new Date(Date.now() + 900_000).toISOString(),
                heartbeat_interval_ms: 25000,
                limits: {},
                accounts: [],
            }),
        )
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    return { server, port: (server.address() as AddressInfo).port, wss }
}

function child(
    script: string,
    extra: NodeJS.ProcessEnv,
): Promise<{ code: number | null; out: string }> {
    return new Promise(resolve => {
        const run = spawn(process.execPath, ['-e', script], {
            env: { ...process.env, ...extra },
        })
        let out = ''

        run.stdout.on('data', chunk => (out += chunk))
        run.stderr.on('data', chunk => (out += chunk))
        run.on('close', code => resolve({ code, out }))
    })
}

const packageEntry = join(__dirname, '..', '..', 'dist', 'index.js')
const restScript = `
const { createClient } = require(${JSON.stringify(packageEntry)})
createClient({ token: 't', baseUrl: 'https://localhost:' + process.env.PORT })
    .strategies.list()
    .then(page => { console.log('ok ' + page.data[0].name) }, error => { console.log('failed ' + error.constructor.name); process.exit(3) })
`
const socketScript = `
if (typeof WebSocket === 'undefined') { console.log('skip'); process.exit(0) }
const socket = new WebSocket('wss://localhost:' + process.env.PORT)
socket.addEventListener('message', () => { console.log('ok hello'); socket.close() })
socket.addEventListener('error', () => { console.log('failed'); process.exit(3) })
`

test('the REST client trusts a private CA named by NODE_EXTRA_CA_CERTS, and refuses a certificate of a CA nobody trusts', async () => {
    const { server, port, wss } = await secureServer()

    try {
        const trusted = await child(restScript, {
            PORT: String(port),
            NODE_EXTRA_CA_CERTS: ca,
        })

        assert.equal(trusted.code, 0, trusted.out)
        assert.match(trusted.out, /ok Over TLS/)

        const untrusted = await child(restScript, {
            PORT: String(port),
            NODE_EXTRA_CA_CERTS: strangerCa,
        })

        assert.equal(untrusted.code, 3, untrusted.out)
        assert.match(untrusted.out, /failed APIConnectionError/)
    } finally {
        wss.close()
        server.closeAllConnections()
        server.close()
    }
})

test('the default WebSocket of the runtime trusts the same CA through NODE_EXTRA_CA_CERTS', async () => {
    const { server, port, wss } = await secureServer()

    try {
        const trusted = await child(socketScript, {
            PORT: String(port),
            NODE_EXTRA_CA_CERTS: ca,
        })

        assert.equal(trusted.code, 0, trusted.out)
        assert.match(trusted.out, /^(ok hello|skip)/)
    } finally {
        wss.close()
        server.closeAllConnections()
        server.close()
    }
})

test('the stream trusts a private CA given to the ws package as webSocketOptions.ca, and not without it', async () => {
    const { server, port, wss } = await secureServer()
    const session = (url: string) =>
        new Response(
            JSON.stringify({
                subprotocol: 'traderspost.v1',
                endpoints: {
                    market: {
                        url,
                        ticket: 'abc',
                        expires_at: new Date(
                            Date.now() + 900_000,
                        ).toISOString(),
                    },
                },
                accounts: [],
                limits: {
                    max_connections: 2,
                    max_subscriptions: 25,
                    max_symbols: 100,
                    max_message_bytes: 16384,
                },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
        )
    const client = createClient({
        token: 't',
        baseUrl: 'http://api.invalid',
        fetch: (async () =>
            session(
                `wss://localhost:${port}/stream/market`,
            )) as unknown as typeof fetch,
    })

    try {
        const trusting = client.stream({
            subscriptions: [{ channels: ['quotes'], symbols: ['AAPL'] }],
            webSocket: WS as unknown as WebSocketConstructor,
            webSocketOptions: { ca: readFileSync(ca) },
        })
        const connected = new Promise<void>(resolve =>
            trusting.on('stream.connected', () => resolve()),
        )

        void trusting.start()
        await connected
        await trusting.close()

        const refusing = client.stream({
            subscriptions: [{ channels: ['quotes'], symbols: ['AAPL'] }],
            webSocket: WS as unknown as WebSocketConstructor,
        })
        let connectedAnyway = false

        refusing.on('stream.connected', () => (connectedAnyway = true))

        const failed = new Promise<number>(resolve =>
            refusing.on('stream.reconnecting', event => resolve(event.code)),
        )

        void refusing.start()
        const code = await failed
        await refusing.close()

        assert.equal(
            code,
            1006,
            'a certificate nobody trusts ends the connection',
        )
        assert.equal(connectedAnyway, false)
    } finally {
        wss.close()
        server.closeAllConnections()
        server.close()
    }
})
