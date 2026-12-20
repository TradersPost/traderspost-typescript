# TradersPost TypeScript SDK

The TypeScript client for the [TradersPost API](https://docs.traderspost.io). Use it to
read and change your account, strategies, subscriptions, orders and positions from TypeScript code.

| | |
|---|---|
| Package | `@traderspost/sdk` (npm) |
| Requires | Node.js 20 or newer, or any runtime with `fetch` |
| API | `https://api.traderspost.io`, version 1 (`/v1`) |
| Status | **Preview.** Not published to npm yet. |

## Install

Until the package is published to npm, build it from the repository:

```bash
git clone https://github.com/TradersPost/traderspost-typescript.git
cd traderspost-typescript && npm install && npm run build
```

Once published: `npm install @traderspost/sdk`.

Streaming needs a WebSocket: the global one of Node.js 22+, Bun, Deno and browsers, or on Node.js 20 the optional peer dependency
`ws` (`npm install ws`). Nothing else is needed, and nothing is installed for you.

The package is ESM and CommonJS, with types for both (`import { createClient } from '@traderspost/sdk'` or
`const { createClient } = require('@traderspost/sdk')`).

## Authentication

Every call sends `Authorization: Bearer <token>`. A token is one of:

- a **personal API token**, made in your account settings, for your own account;
- an **OAuth access token**, which a trader's approval gives your app, for the accounts that approved it.

A token acts for one account and carries the scopes it was given. Live trading needs `write:trading:live`; the default scopes
cover reading, configuration and paper trading. Keep tokens out of source control: the client reads `TRADERSPOST_TOKEN` from the
environment when you do not pass one, and refuses to be created with no token at all.

## Quick start

```ts
import { createClient } from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN, and TRADERSPOST_BASE_URL (default https://api.traderspost.io, which is production).
const client = createClient()

async function main(): Promise<void> {
    for await (const strategy of client.strategies.listAll({ owned: true })) {
        console.log(strategy.id, strategy.name)
    }
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
```

[`examples/quickstart.ts`](examples/quickstart.ts) is this snippet, and CI compiles it.

**The default API is production.** Unless `baseUrl` or `TRADERSPOST_BASE_URL` says otherwise, a client talks to
`https://api.traderspost.io`, and a token for a live account trades with real money. Set `TRADERSPOST_BASE_URL` for development and
tests, so a script cannot reach production by accident.

[`examples/dry-run-order.ts`](examples/dry-run-order.ts) previews an order, places it, and handles the errors.

## Configuration

```ts
const client = createClient({
    token: 'tp_...', // default: process.env.TRADERSPOST_TOKEN; creating a client with neither throws a TypeError
    baseUrl: 'https://api.traderspost.io', // default: TRADERSPOST_BASE_URL, else this (production)
    timeout: 30_000, // milliseconds to wait for a response to start, per attempt (default 30000; 0 waits forever)
    maxRetries: 2, // default 2; 0 turns retries off
    fetch: myFetch, // default: the global fetch (undici's with a proxy agent, a test double, ...)
    userAgentSuffix: 'my-app/1.0', // appended to the User-Agent (traderspost-typescript/<VERSION> node/<version> my-app/1.0)
    onResponse: info => console.log(info.status, info.headers.get('RateLimit-Remaining')), // see "Response details"
})
```

The client holds no connection or state of its own (a `client.stream()` holds its own sockets, see Streaming), so one client can be shared by the whole program and by concurrent calls.
Every call also takes a second argument with `signal` (an `AbortSignal`, to cancel the call and its retries) and `timeout` (for that
call):

```ts
await client.account.get({ signal: AbortSignal.timeout(5_000) })
```

### Response details

A call returns the model, not the response. To see how the API answered (rate limit headers, whether a repeated write was answered
from its saved result, the request id, how many tries it took), pass `onResponse` to `createClient` for every call, or in the options
of one call:

```ts
await client.orders.create({ id, body }, { onResponse: info => console.log(info.replayed, info.requestId, info.attempts) })
```

`info` has `status`, `headers`, `requestId`, `replayed` (the `Idempotent-Replayed` header), `attempts`, `method` and `url`. It is
called once per call, after the retries, for failures too. The package also exports `VERSION`.

## Types

Every request is exported under the name of its generated operation (`ListStrategiesRequest`, `CreateConnectionAccountOrderRequest`,
...), so a helper can name its parameter. Enums are string-literal unions with a constant of the same name: `status: 'open'` and
`status: OrderStatusFilter.Open` both compile, and a value the API adds later is passed through to you as it is. Optional properties
accept `undefined` (under `exactOptionalPropertyTypes` too) and are then left out of the request. The body of an operation whose body is
optional is sent as `{}` when you leave it out.

Models use camelCase property names (`nextCursor`, `isActive`); the API's JSON is snake_case. `JSON.stringify(model)` is therefore
not the wire shape, which matters when you log or cache a model and compare it with the API documentation. Decimal values (prices,
quantities) are strings everywhere.

## Pagination

A list takes the filters of the API, and `listAll` walks every page for you, asking for the next page only when the loop does:

```ts
for await (const strategy of client.strategies.listAll({ owned: true })) {
    console.log(strategy.name)
}
```

`client.strategies.list({ cursor })` answers one page, with `pagination.hasMore` and `pagination.nextCursor`.

## Dry runs

An operation that changes something can be previewed first. Each has two methods: `enable` changes things and answers what came of it, and `previewEnable`
takes the same request, changes **nothing** and answers what `enable` would do:

```ts
const preview = await client.strategies.previewEnable({ id }) // preview.wouldChange, preview.unchanged, ...
const result = await client.strategies.enable({ id }) // result.enabled, result.changed
```

## Errors

Every error is a `TradersPostError`, with the `status` of the answer, the `code` of the problem (`not_found`, `validation_failed`,
`rate_limited`, ...: switch on it, not on the message), the parsed `problem`, the `requestId` to quote to support, `retryAfter`
in seconds and the `headers`. The message is the problem's `detail`; it never holds the response.

| Class | When |
|---|---|
| `AuthenticationError` | 401: the token is missing, wrong, expired or revoked |
| `PermissionDeniedError` | 403 (a scope is missing) and 402 (the plan does not include it) |
| `NotFoundError` | 404 |
| `ConflictError` | 409: a conflict with the state, or an Idempotency-Key in use or kept (`idempotency_in_progress`) |
| `ValidationError` | 422, with `errors`: each `field` and its `message` (empty when the whole request is wrong, e.g. `code` `idempotency_key_reused`) |
| `RateLimitError` | 429, with `retryAfter` |
| `ServerError` | 5xx |
| `APIConnectionError`, `APITimeoutError` | there was no answer (`status` is undefined) |

```ts
try {
    await client.orders.create({ id, body: { symbol: 'AAPL', side: OrderSide.Buy, orderType: OrderTypeValue.Market, quantity: '1' } })
} catch (error) {
    if (error instanceof ValidationError) {
        console.error(error.errors) // [{ field: 'quantity', message: '...' }]
    } else if (error instanceof AuthenticationError) {
        console.error('Check the token.')
    } else if (error instanceof NotFoundError) {
        console.error('No such account', error.requestId)
    } else if (error instanceof RateLimitError) {
        console.error('Try again in', error.retryAfter, 'seconds')
    } else {
        throw error
    }
}
```

`error.retryable` says whether trying the same call again can succeed. A call cancelled with your own `AbortSignal` rejects with
that signal's reason (an `AbortError`), not with a `TradersPostError`.

## Retries and idempotency

Every write (POST, PUT, PATCH, DELETE) carries an `Idempotency-Key`: a random UUID, or the `idempotencyKey` you pass in the request.
A call is tried again up to `maxRetries` times, with exponential backoff and jitter, waiting what `Retry-After` asks when it asks
(a wait over 60 seconds is not made: you get the error, with `retryAfter` set). Every try of one call carries the same key.

The rule is strict, because a missed order is better than a duplicate one:

- A **read** is retried after a 429, 502, 503 or 504 and after any connection failure, including a timeout.
- A **write** is retried only where nothing can have been applied: after a 429; after a 503 that carries `Retry-After`, whose body does
  not say `outcome_unknown: true` and whose `Idempotency-Key-Kept` header is not `true`; and after a connection that failed before the
  request was sent (refused, DNS, TLS).
- An **order or position write** (create or modify an order, close a position or all positions, and their previews) is retried only after a 429 or a connection that failed before the request was sent, never after a 503, even one with `Retry-After`: the call may have reached the broker.
- A write is **never** retried after a bare 502, a 503 without `Retry-After`, a 504, a connection reset, or a timeout while waiting
  for the answer: the change may have been made. Read the state, then send it again with a new key if it was not.
- No 4xx other than 429 is retried.

## Safe trading

- Preview a write before you send it, with the `preview...` method of the operation.
- Send your own `idempotencyKey` on every order you may repeat from a restart of your program: the same key and request answers the
  first result and places nothing twice.
- Decimal amounts (quantities, prices) are **strings**, so nothing is rounded on the way.
- Errors are `application/problem+json` (RFC 9457) with a stable `code`.

## Streaming

`client.stream()` gives real-time **quotes, orders and positions** over WebSockets. It is an async iterator of typed events, and it keeps
itself connected for hours: a new session for every connection, your subscriptions again after each reconnect, a ping every 20 seconds,
the session renewed before it ends, and exponential back-off with jitter after a drop. Quotes come from the market endpoint, orders
and positions from the trading endpoint; the stream opens the sockets your subscriptions need, each with its own loop.

> **A TradersPost Paper account cannot be streamed.** It is not in the session's `accounts`, and a token whose only account is a paper
> one gets `422` `no_streamable_accounts`. Stream a broker's own paper account (Alpaca paper, for example), or poll
> `client.orders.list()` and `client.positions.list()` for the TradersPost one. See
> [Streaming](https://docs.traderspost.io/developer-resources/public-api-streaming).

```ts
import { createClient, StreamClosedError } from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN, and TRADERSPOST_BASE_URL (default https://api.traderspost.io, which is production).
const client = createClient()

async function main(): Promise<void> {
    // Quotes come from the market endpoint, orders and positions from the trading one: the stream opens what it needs.
    const stream = client.stream({
        subscriptions: [
            {
                channels: ['quotes'],
                symbols: ['AAPL', 'MSFT'],
                minIntervalMs: 250,
            },
            { channels: ['orders', 'positions'] },
        ],
    })

    process.once('SIGINT', () => void stream.close()) // ends the loop below

    try {
        for await (const event of stream) {
            switch (event.type) {
                case 'quote':
                    console.log(
                        event.data.symbol,
                        event.data.bid,
                        event.data.ask,
                    ) // decimals are strings
                    break
                case 'snapshot':
                    console.log(
                        `${event.stream}: ${event.data.length} items, replace what you hold`,
                    )
                    break
                case 'order':
                    console.log('order', event.order.id, event.order.status)
                    break
                case 'stream.reconnecting':
                    console.log(
                        `${event.endpoint} dropped (${event.code}), back in ${event.delayMs} ms`,
                    )
                    break
            }
        }
    } catch (error) {
        if (error instanceof StreamClosedError) {
            console.error(
                `${error.endpoint} stream ended for good (close ${error.closeCode}): check the token's scopes`,
            )
        } else {
            throw error
        }
    }
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
```

[`examples/stream.ts`](examples/stream.ts) is this snippet, and CI compiles it.

**Which WebSocket.** The stream uses the global `WebSocket` (Node.js 22+, Bun, Deno, browsers), and sends the ticket as the subprotocol
`ticket.<ticket>`. On Node.js 20 there is none: install the optional package with `npm install ws` and the stream finds it (it sends the
ticket as an `Authorization` header), or pass any other implementation as `webSocket`. Without either, `start()` and the loop fail with a
`StreamUnavailableError` that says to install `ws`. The global `WebSocket` hides the handshake's status and headers, so when the server
refuses a handshake with 503 or 429 the stream only sees a failed connection and backs off by its own schedule: the server's
`Retry-After` is not available. `ws` exposes the refused response, so with `ws` the stream honours `Retry-After`; to have that on Node.js
22 too, pass `webSocket: WebSocket` from `ws`.

**Another gateway, your own certificate authority.** `client.stream({ gatewayUrl: 'wss://relay.internal:8443' })` (or the environment
variable `TRADERSPOST_GATEWAY_URL`) connects to your gateway instead of the one the session names: its scheme, host and port replace those
of each session address, whose path (`/stream/market`) is kept, and `http` and `https` mean `ws` and `wss`. A value with a path, query,
credentials or another scheme throws a `TypeError` at once; a different path needs your own `webSocket`. `webSocket` takes any class like the global `WebSocket`, and
`webSocketOptions` is its third constructor argument (with `ws`: `{ ca }`, `{ agent }`) and sends the ticket as the `Authorization`
header, which `ticketIn: 'header' | 'subprotocol'` also sets. To trust a CA of your own, the simplest way for the stream and for REST
alike is the environment: `NODE_EXTRA_CA_CERTS=/path/ca.pem node app.js` (the global `WebSocket` and `fetch` of Node.js read it). For
one client only, give REST a `fetch` that uses an undici `Agent` (`createClient({ fetch: (url, init) => undiciFetch(url, { ...init,
dispatcher: new Agent({ connect: { ca } }) }) })`) and the stream `webSocket: WebSocket` from `ws` with `webSocketOptions: { ca }`.

**Events.** Each event has a `type` you can switch on, and every server message has the `endpoint` it came on (`'market'` or
`'trading'`). Messages are named and typed like the REST answers: camelCase (`connectionAccountId`, `brokerSlug`, `asOf`; the wire's
underscores, documented on the
[Stream messages](https://docs.traderspost.io/developer-resources/public-api-reference/streaming) page, are converted), times are `Date`,
decimals are strings, and the `order` of an `order` message (the wire's `data`, with the `event` that happened and the `fill`) and the `quote` of a quote message are the same `Order` and `Quote` that
`client.orders.get()` and `client.quotes.get()` return. The `position` of a `position` message is a `PositionChange` (`symbol`, `assetClass`, `side`, `quantity`, `closed`, `averageEntryPrice`, null when the broker does not say), not a full `Position`; the items of a `positions` snapshot are full `Position`s. An order's `status` is `OrderStatus` (constants such as
`OrderStatus.Filled`, and a type that is the known values or any other string), so a status a broker adds later is kept as it is.
`quote`, `order`, `position`, `snapshot`, `account.status`, `source.status`, `access.changed`, `subscribed`, `error` and `goodbye` are
typed; an enum the API grows keeps its unknown values. A message of a type this version does not know, or a frame that is not JSON,
is an `unknown` event with the `raw` value: it never ends the stream. The `state` of `account.status` and `source.status` is `'connecting'`, `'open'`, `'reconnecting'` or `'closed'`, and any other string a later gateway adds; `stream.reconnecting`'s `attempt` counts from 1. The stream adds its own events, named `stream.*`:

| Event | When |
|---|---|
| `stream.connected` | An endpoint said `hello` (`reconnected` is true after a drop). After a reconnect, replace what you hold with the snapshots that follow. |
| `stream.reconnecting` | A connection ended and the stream waits `delayMs` before it tries again (`code`, `reason`, and the `error` of a refused handshake). |
| `stream.closed` | An endpoint stopped for good: `cause` is `access-removed` (close 4403), `protocol-error` (4400), `idle` (4410), `replaced` (4409), `no-scope` or `session-refused`. |
| `stream.gap` | You read too slowly and `dropped` events were lost; the endpoint reconnects for fresh snapshots. |
| `stream.renewal_failed` | The session could not be renewed; the socket ends with its session and the stream reconnects. |

**Stopping.** `await stream.close()` ends the stream (closes the sockets with 1000, cancels the timers, the back-off waits and a session
being opened) and is safe to call twice. So are leaving the `for await` loop with `break`, and aborting the `signal` option. Closes 4403
and 4400 are fatal: the loop throws a `StreamClosedError` after the events before it, and a refused session throws the usual
`AuthenticationError` or `PermissionDeniedError`. Close 4410 (idle) ends that endpoint quietly. Close 4409 (a newer connection replaced
this one) is not reconnected unless you pass `reconnectOnReplaced: true`, because two clients would take the stream from each other
forever. No error or event the stream writes ever holds a token or a ticket.

**Slow readers.** Events wait in a queue of `maxQueue` (default 1000). Quotes are conflated: an unread quote of a symbol is replaced by the
newer one, so a slow reader sees the latest value and never a backlog. Orders, positions and snapshots are never replaced; if they pile up
to the bound all the same, the unread data of that endpoint is dropped, a `stream.gap` event says so, and the endpoint reconnects to
receive snapshots. Nothing is lost silently.

**Callbacks instead of a loop.** `stream.on('quote', event => ...)` (or `'*'`) and `await stream.start()`, which resolves when the stream
ends and rejects with the error that ended it. More subscriptions can be added while it runs with `stream.subscribe({ ... })`, which
returns a handle with `unsubscribe()`; `stream.resync(subscription?)` asks for new snapshots after a gap in `seq`.

**Testing.** `client.stream({ webSocket, clock, random })` takes a `WebSocket` constructor, a clock (`now`, `setTimeout`,
`clearTimeout`) and the randomness of the jitter, so a test runs a stream against a fake gateway without a network or a real wait.
Tuning: `pingIntervalMs` (20000), `silenceTimeoutMs` (60000: a connection that says nothing for that long is dropped), `renewLeadMs`
(180000), `backoffBaseMs` (1000) and `backoffMaxMs` (30000).

## Testing your code

The client is an interface (`TradersPostClient`) of plain objects, one interface a group (`StrategiesResource`, ...), so code that
takes a client can be tested with a stub, and nothing needs a network:

```ts
import type { StrategiesResource, TradersPostClient } from '@traderspost/sdk'

async function enabledNames(client: Pick<TradersPostClient, 'strategies'>): Promise<string[]> {
    const names: string[] = []

    for await (const strategy of client.strategies.listAll({ enabled: true })) {
        names.push(strategy.name)
    }

    return names
}

// In a test: an object with the one method the code uses.
const strategies = {
    async *listAll() {
        yield { id: '1', name: 'Momentum' }
    },
} as unknown as StrategiesResource

console.assert((await enabledNames({ strategies })).join() === 'Momentum')
```

`@traderspost/sdk/testing` has a ready-made fake: methods you stub are used, any other call throws, so a test never reaches the network
by accident, and no cast is needed:

```ts
import { fakeClient } from '@traderspost/sdk/testing'

const client = fakeClient({ account: { get: async () => ({ id: '1', name: 'Test' } as AccountDetails) } })
```

To test the real client against a fake server instead, pass `fetch` to `createClient` and answer with a `Response`.

## Versioning

The package follows [semantic versioning](https://semver.org). While it is `0.x`, a minor version may change the API; every release
is listed in the repository's releases. The API itself is versioned in the path (`/v1`): a new version of this package never
changes what `/v1` does.

## Documentation

- [API reference and guides](https://docs.traderspost.io)
- [The `tp` command line](https://github.com/TradersPost/traderspost-cli), for the same API from a terminal

## Licence

Licensed under the [Apache License 2.0](LICENSE).

## About this repository

Most of it is generated by a pinned OpenAPI Generator from the API description and is rewritten on every sync: do not edit
generated files by hand, because a sync replaces them. It is kept in step with the API by pull requests from the TradersPost
team. Report a problem with this SDK by [opening an issue](../../issues); for the API or your account, contact TradersPost support. Security problems: see [SECURITY.md](SECURITY.md).
