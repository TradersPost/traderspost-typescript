# TradersPost TypeScript SDK

The TypeScript client for the [TradersPost API](https://docs.traderspost.io). Use it to
read and change your account, strategies, subscriptions, orders and positions from TypeScript code.

| Property | Value |
|---|---|
| Package | `@traderspost/sdk` (npm) |
| Requires | Node.js 20 or newer, or any runtime with `fetch` |
| API | `https://api.traderspost.io`, version 1 (`/v1`) |
| Status | **Preview.** Version 0.5.0 is published to npm. |

## Install

```bash
npm install @traderspost/sdk
```

Streaming needs a WebSocket. On Node.js, install the optional peer dependency `ws` (`npm install ws`): Node.js 20 has no WebSocket of its
own, and the global one of Node.js 22+ hides why a connection was refused. Bun, Deno and browsers use their global one. Nothing is installed for you.

To install from the source instead, the npm registry is still needed for the build tools.

**From a folder**, build it first, then install it:

```bash
(cd ../traderspost-typescript-sdk && npm ci)   # builds dist/
npm install ../traderspost-typescript-sdk
```

npm links the folder, so run `npm ci` in it again after you update it. npm 12 does not run a dependency's scripts unless your project
allows them, so without the first command the install reports success and the import fails. npm may warn that it blocked the
package's `prepare` script; the folder is already built, so that changes nothing.

**From a git URL**, npm builds the package while it fetches it. npm 12 refuses git dependencies unless your project allows them, so put
that in the project's `.npmrc`, where `npm ci` reads it too:

```bash
echo 'allow-git=root' >> .npmrc
npm install git+https://github.com/TradersPost/traderspost-typescript-sdk.git
```

The same warning about a blocked `prepare` script can appear; the package is built all the same.

The package is ESM and CommonJS, with types for both (`import { createClient } from '@traderspost/sdk'` or
`const { createClient } = require('@traderspost/sdk')`).

## Authentication

Every call sends `Authorization: Bearer <token>`. A token is one of:

- a **personal API token**, made in your account settings, for your own account;
- an **OAuth access token**, which a trader's approval gives your app, for the accounts that approved it.

A token acts for one account and carries the scopes it was given. Live trading needs `write:trading:live`; the default scopes
cover reading, configuration and paper trading. Keep tokens out of source control: read them from the environment. When you
pass no token, `createClient()` reads `TRADERSPOST_TOKEN`; with neither, building the client throws a `ConfigurationError`,
and no call ever sends an empty bearer.

**The default API is production.** Unless you point it elsewhere with the `baseUrl` option, the client talks to `https://api.traderspost.io`, and a token for a live account trades with real money: set it before you run an example against a
development or staging host, or the token goes to production. The only environment variable the client reads for its
settings is `TRADERSPOST_TOKEN`: no variable changes the address, so a stray one cannot send your token to another server.
A token without `write:trading:live` cannot place a live order whatever the address.

## Sign in with OAuth

An app that acts for other people asks each person to approve it instead of asking for their tokens: the OAuth 2.1 authorization code
flow with PKCE (`S256`), which the API supports with refresh tokens and apps that register themselves. The result is an OAuth access
token for [Authentication](#authentication): the account of the person who approved, and the scopes they approved.
`OAuth` has one call for each step and needs neither a token nor a client. It sends nothing for the steps that need no server.

1. **Make the helpers** with your app: `new OAuth({ clientId })`. An app is a client id you registered (`oauth.register({ name, redirectUris })`), or the
   `https` address of a file it hosts (`ClientMetadataDocument` writes it). A server other than production says where its sign-in
   page is: read it with `oauth.discover()` and give it to the helpers with `withMetadata(config, metadata)`. Reading it checks that
   the server's `issuer` is exactly the address you asked, character for character. The helpers use `https` for every address; plain
   `http` is accepted only for `localhost`, `127.0.0.1` and `[::1]`.
2. **Build the authorization request** with `await oauth.newAuthorizationRequest({ redirectUri, scopes })`: the address to send the person to, the redirect address you
   registered, and the scopes you ask for (`Scope` and `Scope.defaults()`; leave them out and the request names none, which the API reads as the
   two read scopes only; the helpers' default set, which you pass yourself, is read, configuration, paper trading and the two streams,
   never live trading). It returns `url`, `state` and `codeVerifier`. Keep the state and the
   code verifier on your server, in the person's session, **never in the address or the browser**.
3. **Send the person to the address.** They sign in to TradersPost and approve or refuse.
4. **Read the redirect** with `parseCallback(callbackUrl, state, issuer)`: it gives the code only when the state is the one you kept and the answer
   comes from the authorization server you asked (the `iss` of RFC 9207). A redirect that repeats `state`, `iss` or `code` is refused.
   When the person said no, or anything is wrong, it raises `OAuthError`, and the code is not used.
5. **Trade the code for tokens** with `oauth.exchange({ code, redirectUri, codeVerifier })` and the code verifier. A code works once: using it twice is an
   `invalid_grant` that also revokes the tokens it gave. If the call ends without an answer (a connection or timeout error, or a call
   you cancelled or aborted), or with an answer that cannot be used (a proxy's 5xx, not JSON, too large), the server may already have
   spent the code: start the sign-in again rather than send it twice.
6. **Use the access token** as the token of the client, where you would pass a personal API token ([Authentication](#authentication)).
7. **Renew it** with `oauth.refresh({ refreshToken })` before it ends (`tokens.expired(marginMs)`, with the margin in milliseconds says when). The refresh token changes at each renewal:
   **store the new one**, and keep the tokens like passwords. A renewal may ask for fewer scopes than the approval gave, never more.
   A renewal that ends without an answer (a connection or timeout error, or a call you cancelled or aborted), or with an answer that
   cannot be used (a proxy's 5xx, not JSON, too large), may already have spent the old refresh token, and sending a spent one again
   revokes the whole grant: sign the person in again instead of retrying with it.
   A program that renews by itself (a token provider) therefore forgets the refresh token before it sends it, and keeps the new tokens in
   memory before it stores them, so a failure of either step never sends a spent token. It lets a renewal that has started finish and
   keeps its tokens, also when the caller that needed them gives up or the program is about to end.
   Programs that share one stored token need a lock that all of them take. Under it, each reads the stored tokens again and renews only
   if those have expired. It stores them **without** the refresh token before it sends it, so none is there to be sent twice, and stores
   the new tokens before it lets the lock go. If the renewal fails, it puts the old token back and never sends it again itself: another
   program, or a restart, may try it once. A program that finds no refresh token signs the person in again.

The tokens come back as `TokenSet`. The SDK does not store them, does not renew them by itself and does not listen for the
redirect: your app does, in the way its kind of app does it (a web page, a command line tool on a loopback address, a private-use
address scheme on a phone). Printing a `TokenSet` or turning it into JSON leaves the
tokens out on purpose, so store the access token, the refresh token, the expiry and the scopes yourself
(in an encrypted store, like a password) and rebuild the `TokenSet` from them with `new TokenSet({ accessToken, refreshToken, scopes, expiresAt })`.

**A server-side app with a secret** (a confidential app) passes it to the helpers (`new OAuth({ clientId, clientSecret })`, adding `clientAuth: 'client_secret_basic'` for HTTP Basic), which send it in the body of the
token request, or as HTTP Basic when you choose that: never both. Keep the secret out of source control, as for a token. A public app (a program people
install, a single-page app) has no secret and relies on PKCE.

**Errors.** Every refusal of an OAuth endpoint is `OAuthError`, and it is not an error of a call of the API. It carries
`code`, `description`, `status`, `retryAfter` (in seconds) and `challenge`: `invalid_grant` (a code or refresh token that is used, expired or revoked: sign the person in again),
`invalid_client` (a wrong secret), `invalid_scope`, `invalid_target`, and `temporarily_unavailable` with the wait it asks for when the
token endpoint's limit of 30 requests a minute for each app and address is passed. A server that cannot be reached is the connection or
timeout error of the SDK, as for any call. The helpers never follow a redirect, because a token request carries a secret: an answer that is
a redirect is a `bad_response`. If you give the helpers your own HTTP client, it must not follow redirects either.

An access token lasts one hour, so a program that runs longer, a stream above all, gives the client a `tokenProvider` instead of a
`token`: a function (which may be async) that returns the current access token. It is called before every request and before every
streaming session is opened (the first connection, each renewal and each reconnect). The SDK keeps nothing of what it returns and
renews nothing by itself: keep the `TokenSet`, refresh it when `expired` and return `accessToken`. Run one refresh at a time, forget
the refresh token before you send it (a refresh that fails may have spent it: the person signs in again) and keep the new tokens in
memory before you store them, as below, since sending a spent refresh token again revokes the grant. Let a
running refresh finish before the program exits, also when the call that started it gave up, so that its tokens are kept. Several
processes that share one token store take a lock, read the tokens again and refresh only if those have expired: they save the store
without the refresh token before sending it, save the new tokens on success, and put it back if the refresh fails, never to send it
again from that process. No token stays in the store while it is being sent. A provider
that throws or returns nothing fails that call with a `ConfigurationError` (your error is its `cause`) before anything is sent. A
stream that has never connected ends with that error; once it has connected, a reconnect or a renewal asks the provider again
after its back-off.

```ts
import {
    APIConnectionError,
    APITimeoutError,
    createClient,
    Scope,
    OAuth,
    OAuthError,
    parseCallback,
} from '@traderspost/sdk'

// A stand-in for the token endpoint, so this program sends nothing to a real server. Leave `fetch` out in your app.
const fakeServer: typeof fetch = async () =>
    new Response(
        JSON.stringify({
            access_token: 'example-access-token',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'example-refresh-token',
            scope: 'read:account read:trading',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
    )

async function main(): Promise<void> {
    // 1. Make the helpers. They need an app (a client id you registered) and no token. A confidential app adds clientSecret.
    const oauth = new OAuth({ clientId: 'example-app', fetch: fakeServer })
    const redirectUri = 'https://app.example/callback'

    // 2. Build the authorization request: send the person to `url`; keep `state` and `codeVerifier` in their session on your server.
    const request = await oauth.newAuthorizationRequest({
        redirectUri,
        scopes: Scope.defaults(),
    })

    console.log('send the person to', request.url)

    // 3. The person approves and the server sends them back to your redirect address (made up here).
    const issuer = 'https://api.traderspost.io'
    const callback = `${redirectUri}?code=example-code&state=${encodeURIComponent(request.state)}&iss=${encodeURIComponent(issuer)}`

    // The one refresh that is running, if any. It goes on when the call that started it gives up.
    let renewing: Promise<string> | undefined

    try {
        // 4. Read the redirect: the state and the issuer must match, or the code is not used.
        const code = parseCallback(callback, request.state, issuer)

        // 5. Trade the code (it works once) for tokens.
        let tokens = await oauth.exchange({
            code,
            redirectUri,
            codeVerifier: request.codeVerifier,
        })

        // 6. Give the client a function that returns the current access token: it is called before every request and every
        //    streaming session. It renews the token when it is (nearly) expired. The margin is two hours so that the fake token of
        //    one hour takes this path; use a minute or so in an app. The refresh token changes at each renewal, so store the new one.
        let unsent: string | undefined = tokens.refreshToken // the refresh token that was never sent
        const tokenProvider = (): Promise<string> =>
            (renewing ??= (async () => {
                if (tokens.expired(2 * 60 * 60 * 1000)) {
                    const spent = unsent
                    if (!spent) {
                        throw new Error(
                            'Sign in again: there is no refresh token that is safe to send.',
                        )
                    }
                    unsent = undefined // never sent twice, whatever becomes of the refresh
                    tokens = await oauth.refresh({ refreshToken: spent }) // in memory first
                    unsent = tokens.refreshToken
                    // Then store tokens.accessToken, tokens.refreshToken, tokens.expiresAt and tokens.scopes here.
                }

                return tokens.accessToken
            })().finally(() => (renewing = undefined)))

        createClient({ tokenProvider })

        // 7. The provider is what the client calls; here it is called once by hand, so that this program renews.
        await tokenProvider()

        console.log('signed in for', tokens.scopes.join(' '))
    } catch (error) {
        // Let a running refresh finish before this program exits, so that its new tokens are kept; its failure is not news here.
        await renewing?.catch(() => undefined)

        if (error instanceof OAuthError) {
            // The server or the redirect refused: `code` says why (invalid_grant: sign the person in again). After
            // `bad_response`, an answer the SDK could not use, the code or the refresh token counts as spent too.
            console.error(error.code, error.description)
            process.exit(1)
        }

        if (
            error instanceof APIConnectionError ||
            error instanceof APITimeoutError
        ) {
            // No whole answer: the code or the refresh token may already be spent, so do not send it again: start the sign-in again.
            console.error('no whole answer from the server:', error.message)
            process.exit(1)
        }

        throw error
    }
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
```

[`examples/oauth.ts`](examples/oauth.ts) is compiled by CI.

## Quick start

```ts
import { createClient } from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN. The API is https://api.traderspost.io, which is production: pass baseUrl to point elsewhere.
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
[`examples/dry-run-order.ts`](examples/dry-run-order.ts) previews an order and handles the errors.

## The client

`createClient()` is the entry point. It has one property per group of the API (`account`, `brokers`, `connectionAccounts`, `connections`, `options`, `orders`, `positions`, `quotes`, `signals`, `strategies`, `streaming`, `subscriptions`, `tickers` and `trades`) with one method per operation, named for what it does: the name the `tp` command line gives the operation.

The client is a `TradersPostClient`, an interface of plain objects: one `readonly` object for each group (`client.orders` is an `OrdersResource`), and `client.stream()` for the live streams. A method takes **one request object** with the path parameters, the filters and the `body`, and answers a promise of a typed model.

```ts
const account = await client.account.get()
const order = await client.orders.create({
    id: connectionAccountId,
    body: { symbol: 'AAPL', side: OrderSide.Buy, orderType: OrderType.Market, quantity: '10' },
})
const enabled = await client.strategies.enable({ id: 'strategy-id' })
```

Enums such as `OrderSide`, `OrderType` and `TradingMode` are exported by the package.

## Configuration

```ts
const client = createClient({
    token: 'tp_...', // default: process.env.TRADERSPOST_TOKEN; creating a client with neither throws a ConfigurationError
    baseUrl: 'https://api.traderspost.io', // default: this (production); no environment variable is read for it
    gatewayUrl: 'wss://relay.internal:8443', // streams only: another gateway than the one a session names
    timeout: 30_000, // milliseconds for the whole call, the token provider included (default 30000; 0 waits forever)
    fetch: myFetch, // default: the global fetch (undici's with a proxy agent, a test double, ...)
    userAgentSuffix: 'my-app/1.0', // appended to the User-Agent (traderspost-typescript/<VERSION> node/<version> my-app/1.0)
    onResponse: info => console.log(info.status, info.headers.get('RateLimit-Remaining')), // see "The HTTP answer"
})
```

A write that times out is reported with `outcomeUnknown: true`, also when the connection never opened: `fetch` does not say whether it
did. With the default `fetch`, Node's own connect timeout, which does say so (`retryable: true`), is 10 seconds, so a `timeout` of
10000 or less hides it.

Your own `fetch` must not retry: a retry hides that an earlier attempt was delivered. Because the SDK cannot know what it did, a write
that got no answer through it is reported with `outcomeUnknown: true` and `retryable: false`, whatever its error says.
The same holds for a replaced `globalThis.fetch` or a retrying global dispatcher (undici `setGlobalDispatcher`): it must not retry
writes. The SDK takes whatever is in `globalThis.fetch` for its own, and cannot tell. It is called on its own, so a method that
uses `this` must be bound by you: `fetch: transport.fetch.bind(transport)`.

`console.log` and `util.inspect` show a webhook's address (`getWebhook`, `rotateWebhook`) and a streaming ticket (`streaming.open`) as
`***`. The value itself, and `JSON.stringify`, are unchanged, and a browser console does not use this: do not log these objects.

The same in every SDK:

- **Token.** Pass it as `token`, or set `TRADERSPOST_TOKEN`; [Authentication](#authentication) says what happens with neither.
- **Production by default.** The client calls `https://api.traderspost.io` unless you set `baseUrl`; [Another environment](#another-environment-development-and-testing) shows the options and the opt-in helper that read an address.
- **Gateway.** `gatewayUrl` moves the streams only (a path on it, such as a proxy at `/tp`, is kept in front of the stream path); left out, a stream connects to the address its streaming session names. The ticket is sent to that host: name only one you trust.
- **Timeout.** 30 seconds by default, for the headers and the body of one request.
- **Sharing.** The client holds no connection or state of its own (a `client.stream()` holds its own sockets, see Streaming), so one client can be shared by the whole program and by concurrent calls.

## Types

Requests and answers are typed models. In every SDK ids are strings (a broker's order id is not a UUID: pass a model's `id` back as it
is), decimal amounts such as prices and quantities are strings in the answers, so no digit is lost, and a value the API adds to an enum
later never fails reading an answer ([Versioning](#versioning)). How a request writes a decimal is under [Decimals](#decimals). TypeScript spells the rest as follows.

Every request is exported under the name of the call that takes it: the group and the method (`StrategiesListRequest` for
`client.strategies.list`, `OrdersCreateRequest` for `client.orders.create`, ...), so a helper can name its parameter. Enums are string-literal unions with a constant of the same name: `status: 'open'` and
`status: OrderStatusFilter.Open` both compile. Optional properties
accept `undefined` (under `exactOptionalPropertyTypes` too) and are then left out of the request. The body of an operation whose body is
optional is sent as `{}` when you leave it out.

Models use camelCase property names (`nextCursor`, `isActive`); the API's JSON is snake_case. `JSON.stringify(model)` is therefore
not the wire shape, which matters when you log or cache a model and compare it with the API documentation.

## Another environment (development and testing)

A client talks to production unless you say otherwise ([Authentication](#authentication)). Pointing it elsewhere is always explicit, in one of
three ways, and the SDK never reads an address from the environment on its own.

1. **Options**: `baseUrl` for the API and `gatewayUrl` for the stream gateway (see [Configuration](#configuration)).
2. **The opt-in helper** `TradersPostClient.fromEnv()` reads `TRADERSPOST_TOKEN`, `TRADERSPOST_BASE_URL` and `TRADERSPOST_GATEWAY_URL`, and nothing else, when you call it. An option you pass wins over its variable. An empty variable counts as unset. It is for development, tests and the CI of your own app; a customer-facing app uses `createClient`.
3. **A private certificate authority** (a development stack with its own CA): for the REST client and the stream's default `WebSocket`, start node with `NODE_EXTRA_CA_CERTS=/path/ca.pem` (tested here against a local TLS server signed by a throwaway CA). For one client only, the stream takes the CA per socket with the `ws` package: `client.stream({ webSocket: WebSocket, webSocketOptions: { ca: readFileSync('/path/ca.pem') } })` (`WebSocket` from `ws`; also tested). Without the CA, the connection fails and the stream reports it as a reconnect. For the REST client of one process only, pass your own `fetch` built with that CA (undici's `Agent({ connect: { ca } })`).

Trust the CA rather than turning certificate verification off: the token travels in every request.

```ts
import { createClient, TradersPostClient } from '@traderspost/sdk'

// 1. Options, explicit and always: the default is production. A path on either address is kept as a prefix
//    (a gateway behind a proxy at https://proxy.example/tp is gatewayUrl: 'wss://proxy.example/tp').
export const development = createClient({
    token: 'tp_...',
    baseUrl: 'https://api.staging.example',
    gatewayUrl: 'wss://stream.staging.example', // optional: default is the address the streaming session names
})

// 2. The opt-in helper reads TRADERSPOST_TOKEN, TRADERSPOST_BASE_URL and TRADERSPOST_GATEWAY_URL, only when you call it.
//    For development, tests and CI of your own app; a customer-facing app uses createClient().
export const fromEnvironment = TradersPostClient.fromEnv()

// 3. A private certificate authority for a development stack: start node with NODE_EXTRA_CA_CERTS=/path/ca.pem
//    (REST and the default WebSocket), or give the stream's `ws` sockets the CA of this client only:
//      client.stream({ webSocket: WebSocket /* from 'ws' */, webSocketOptions: { ca: readFileSync('/path/ca.pem') } })
```

[`examples/another-environment.ts`](examples/another-environment.ts) is compiled by CI.

## Pagination

A list call answers one page: `data` holds the items and `pagination.nextCursor` the cursor of the next page (`pagination.hasMore` says whether there is one). To walk every item without handling cursors, use `listAll`, an async generator over every item of every page (`for await`). It requests a page only when the loop needs one, so you can stop early and the requests stop with you: nothing is read ahead, and no helper collects everything (each page is one request, so you decide how many to make). It keeps the filters you set, `limit` sets the size of a page, and the walk ends when the API says there is no next page or a page repeats its cursor. An error from the API throws from the loop. Quotes and the expirations and strikes of options are not paged, so there is no next page to ask for: a call quotes at most 25 symbols, and strikes are the 12 rows nearest the current price unless you ask for more (200 at most).

```ts
for await (const strategy of client.strategies.listAll({ owned: true })) {
    console.log(strategy.name)
}
```

`client.strategies.list({ cursor })` answers one page when you want to keep the cursor.

## Per-call options

The options of a call apply to that call only; the client is untouched.

Every call takes an options object as its last argument: `RequestOptions`, or `KeylessRequestOptions` (the same without `idempotencyKey`) on a read and a preview:

| Option | Meaning |
|---|---|
| `timeout` | This call's deadline, for the headers **and** the body, instead of the client's. In milliseconds. |
| `idempotencyKey` | A write only: the key this call is sent with, instead of the random one. A read or a preview given one is an invalid-argument error, since a key means nothing there. The type of a read or a preview has no such option, so a script that passes one anyway gets the `InvalidArgumentError` at run time. |
| `headers` | Extra request headers for this call (a trace id). `Authorization`, `Content-Type`, `Accept`, `User-Agent` and `Idempotency-Key` are the SDK's (add to the User-Agent with the client's own option): naming one is an invalid-argument error, and nothing is sent. `User-Agent` is the SDK's too (`userAgentSuffix` of the client extends it): naming it is refused the same way, never skipped. |
| `onResponse` | A callback that receives the status, the headers and the request id of the final answer, an error answer included. It receives an `info` (see "The HTTP answer"). `createClient({ onResponse })` sets one for every call. |
| Cancelling: `signal` | An `AbortSignal` that cancels the call (`AbortSignal.timeout(5_000)`). |

```ts
await client.account.get({ signal: AbortSignal.timeout(5_000), timeout: 2_000, headers: { 'X-Trace-Id': 'abc' } })
```

`listAll` passes the options to every page request. There is no per-call retry option: the SDK never retries.

## Dry runs

An operation that changes something and can be previewed comes as two methods: `enable` does it and answers what
it came to, and `previewEnable` sends the same request as a dry run (`dry_run=true`), changes **nothing** and answers
what the call would do. The API wraps a dry run as `{dry_run, result, preview}`; the SDK takes the member out for you, so a preview
is a model of its own (such as `StrategyTogglePreview`), never an envelope you have to take apart. A preview needs the same scopes
as the write. It changes nothing, so it takes no idempotency key.

```ts
const preview = await client.strategies.previewEnable({ id }) // preview.wouldChange, preview.unchanged, ...
const result = await client.strategies.enable({ id }) // result.enabled, result.changed
```

A preview takes no idempotency key: the option does not exist on it, and one passed anyway is refused with an `InvalidArgumentError` before anything is sent.
[`examples/dry-run-order.ts`](examples/dry-run-order.ts) previews an order and handles the errors.

## Errors

Every error the SDK throws is a `TradersPostError`.

API errors share the branch `ApiError`, with a subclass for each status in the table below; any other status is `ApiError` itself, so no refusal is lost. Connection, timeout, configuration and invalid-argument errors are outside that branch: no whole answer arrived, or nothing was sent.

| Status | Class | When |
|---|---|---|
| 400 | `BadRequestError` | the request is malformed (a cursor that is not one, a body that is not JSON) |
| 401 | `AuthenticationError` | the token is missing, wrong, expired or revoked |
| 402 | `PaymentRequiredError` | the plan does not include it |
| 403 | `PermissionDeniedError` | the token lacks a scope (`requiredScopes` names them), or the account may not do this |
| 404 | `NotFoundError` | there is no such thing on this account |
| 409 | `ConflictError` | the call conflicts with the state, or its `Idempotency-Key` is in use by a call still running (`idempotency_in_progress`) |
| 422 | `ValidationError` | a value is refused: `errors` lists each field and why; the list is empty when the whole request is refused (`order_refused`, `idempotency_key_reused`), so switch on the code |
| 429 | `RateLimitError` | too many requests; `retryAfter` says how long the API asks to wait |
| 5xx | `ServerError` | the API or a broker behind it failed |
| any other (405, 410, 413, ...) | `ApiError` itself | a refusal without a kind of its own |
| none | `APIConnectionError` | no whole answer arrived: refused, reset, cut off, DNS, TLS |
| none | `APITimeoutError` | the deadline passed, before the headers or while the body was read |
| none | `ConfigurationError` | the client was built without a token, or with an option that cannot work: nothing was sent |
| none | `InvalidArgumentError` | an argument the client refuses before sending it: nothing was sent |

```ts
try {
    await client.orders.create({ id, body: { symbol: 'AAPL', side: OrderSide.Buy, orderType: OrderType.Market, quantity: '1' } })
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

What an error holds (the status, the headers, the body and the problem only when the API answered):

| Member | Holds |
|---|---|
| `status` | the HTTP status |
| `code` | the API's stable problem code (`not_found`, `validation_failed`, `rate_limited`, ...): switch on it, not on the message |
| `message` | what happened in a sentence: the problem's `detail`, else its `title`. It never holds the response. |
| `problem` | the parsed `application/problem+json` body |
| `requestId` | the id to quote to TradersPost support (the problem's, else the `X-Request-Id` header) |
| `retryAfter` | how long the API asked to wait, from `Retry-After` as seconds or as an HTTP date (a number of seconds; `undefined` when there is none) |
| `headers` | all the headers of the answer |
| `body` | the body of the answer, not parsed |
| `idempotencyKey` | for a write, the `Idempotency-Key` it was sent with (yours, or the one the SDK made), also when no whole answer came; empty for a read |
| `retryable` | advice: whether sending the same call again is safe (below) |
| `outcomeUnknown` | whether a write may have been applied (below) |

The `body` of a successful answer the SDK could not use is on the error, except of `streaming.open`, `strategies.getWebhook` and `strategies.rotateWebhook`: their answers hold a secret, so no error keeps them, and the message says so. An `OAuthError` carries no body; one about a token or registration answer says it was left out. No message repeats body text. `body` is empty when a compressed error answer could not be unpacked. An `ApiError` has `status`, `code`, `problem`, `body`, `headers`, `requestId` and `retryAfter`; every error has `idempotencyKey`, `retryable` and `outcomeUnknown`. `APIConnectionError` and `APITimeoutError` keep the underlying error in `cause`. `ConfigurationError` covers a missing token or a bad base or gateway URL, `InvalidArgumentError` an argument that cannot be valid (a subscription without channels), both found before any call.

`ConflictError` also covers an `Idempotency-Key` that was kept after a failure that may have been applied. `ValidationError.errors` is empty when the problem is the request as a whole, for example an `Idempotency-Key` reused for a different request (`code` `idempotency_key_reused`).

The `errors[].field` names of a `ValidationError` are the API's own, in snake case (`limit_price` for `limitPrice`).

A call cancelled with your own `AbortSignal` rejects with that signal's reason (an `AbortError`), not with a `TradersPostError`, except a write that had already been sent: it rejects with an `APIConnectionError` with `idempotencyKey`, `outcomeUnknown: true` and the reason as `cause`.

`outcomeUnknown` speaks about API writes, not `oauth.exchange` or `oauth.refresh`. After any abort, timeout, connection error or unusable answer (`bad_response`: a 5xx from a proxy, not JSON, too large) of those two calls, treat the code or the refresh token as spent: the server may have used it, and sending an old refresh token again revokes the whole grant. Ask the person to authorize again.

`retryable` is advice only: the SDK never retries a call, you decide. **`outcome_unknown`** is true only for a write that may have been applied and for which there is no definitive answer: a problem body that says `outcome_unknown: true` marks a write so on any status, a `4xx` included, as is a write answered `409` `idempotency_in_progress` (or a `409` whose body names no code), and a read and a preview never are; [Retries and idempotency](#retries-and-idempotency) says when, and what to do then.

## Retries and idempotency

**The SDK never retries a call: handle a failure yourself.** One call is one request: no repeat, no backoff, no sleeping on `Retry-After`, and no
option to turn retries on. Whether to repeat a call, when and how many times is yours to decide. A timeout, a `429`, a `5xx` or a lost connection
fails the call at once with an error (`TradersPostError`), and it holds what you need to decide (see [Errors](#errors)). A failure with no whole answer (`APIConnectionError`, `APITimeoutError`) carries the underlying error as `cause`. With your own `fetch`, its error is not kept, because it can quote the request: the message names its class, and `cause` holds only its errno code when it has one. A write that got no answer through your `fetch` is always of unknown outcome and not retryable, so your `fetch` must not retry: its last error says nothing about an earlier attempt. The timeout covers
the whole answer, headers and body.

Every write (`POST`, `PUT`, `PATCH`, `DELETE`) carries an `Idempotency-Key`: a random UUID for each call, or yours (`idempotencyKey` in the request, or in the options of the call). The error of a
failed write names the key it was sent with (`error.idempotencyKey`). To repeat a write, send it again with the **same** key: the API answers the first
result if the call was applied and applies it once if not, so nothing is done twice. A new key is a new call. The API keeps a key for 24 hours and answers a
repeated key with the first result and the header `Idempotent-Replayed: true`. One answer is not repeated in full: the new URL of a rotated
strategy webhook is a secret, so a repeated key of that call says the rotation was applied and leaves the URL out, and the SDK reports it as an
error with the code `secret_not_replayed`. Read the URL with `client.strategies.getWebhook({ id })`; do not
rotate again with a new key, which replaces the URL again. A call that failed before anything was applied does not use its key up. When
the answer says the key is kept (`Idempotency-Key-Kept: true`) the call may have been applied: the same key is refused with a `409`
`idempotency_in_progress` until the first call is settled, so read the state first. A missed order is better than a duplicate one.

```ts
try {
    return await client.orders.create({ id, body, idempotencyKey: 'signal-4711' })
} catch (error) {
    if (error instanceof RateLimitError) {
        const seconds = error.retryAfter ?? 1

        await new Promise(resolve => setTimeout(resolve, seconds * 1000))

        // The same request with the same key: the answer to the first call if it was applied, never a second order.
        return await client.orders.create({ id, body, idempotencyKey: error.idempotencyKey })
    }

    throw error
}
```

`error.retryable` is **advice only**, and the SDK never acts on it. It is true only where repeating the same call (a write: with the same idempotency key)
is safe:

- A read: after a `429`, `502`, `503` or `504`, and when no whole answer came (a timeout included).
- A write: only after a `429`, after a `503` that carries `Retry-After` and does not say `outcome_unknown` or `Idempotency-Key-Kept: true`, and after a
  connection that failed before the request was sent (host not found, connection refused).
- A write that reaches a broker (placing, modifying or cancelling an order, cancelling all orders, closing a position, closing all positions, and the
  previews of them): only after a `429` (the API's own rate limit, nothing reached the broker) or a connection that failed before the request was sent,
  never after a `503`.
- It is false for a write after a bare `502`, `503` or `504`, a timeout, a lost connection or a body that stalled (it may have been applied: read the
  state, then decide), and for every other `4xx`.

`error.outcomeUnknown` is true only for a **write** that may have been applied, with no definitive answer. A problem body that says
`outcome_unknown: true`, or an answer with `Idempotency-Key-Kept: true`, marks a write unknown on **any** status, a `422` or a `500` included. It is also true for a write after a timeout, a lost connection or a
stalled body once the request was sent, a success answer that cannot be read, a `408`, or a bare `502`, `503` or `504` (a `503` without `Retry-After`); a `500` or any other `5xx` never counts on its own for a write that does not reach a broker. For a write
that reaches a broker (the list above) any `5xx` (`500`, `502`, `503` with or without `Retry-After`, `504`) and a `408` leave the outcome unknown,
whatever `Retry-After` or the body say: the API cannot tell whether the order reached the broker. A `5xx` whose
compressed body cannot be read leaves any write of unknown outcome, also with `Retry-After`: the unread body may have said so. It is never true for a read or a preview (a dry run
changes nothing), whatever the answer says, nor for a failure before the request was sent, nor for a `429` or another `4xx` whose body and headers do not say it
(one exception, below), and never together with the advice to retry. **When the
outcome is unknown the call may have been applied: read the state, or repeat it with the same idempotency key; never repeat it with a new key.**

The exception is a write answered `409` `idempotency_in_progress`, or a `409` whose body names no code: its outcome is unknown too, because the answer does not say whether the first
call was applied. That code comes when a key is used again while the first call is still running (also when the HTTP library underneath sent the same request
a second time over a connection that had died), or when the key was kept by a call that may have been applied. With `Retry-After` the first call is
still running: wait that long and send the same request with the same key. Without `Retry-After` the same key is not run again: read the state, and
only if the change did not happen send it with a new key.

### After a timeout on `orders.create`

A timeout while waiting for the answer to a write (`APITimeoutError`), or a lost connection (`APIConnectionError`, such as a connection reset), leaves you not knowing whether the order was placed. **The SDK does not send it again for you**, because it can have been placed. The safe repeat is **the same request with the same `Idempotency-Key`**, which can never place the order twice:

- the first call finished: the same key answers its result again (`Idempotent-Replayed: true`) and places nothing new;
- the first call is still running: `409` `idempotency_in_progress` with `Retry-After`: wait that long and send the same request with the same key again;
- the first call may have been applied and its key is kept (`409` `idempotency_in_progress` with no `Retry-After`, `Idempotency-Key-Kept: true`): read the orders and positions before you do anything else.

Pass your own key and keep it for the repeat (a key the SDK made for the call is on the error as `error.idempotencyKey`):

```ts
import { APIConnectionError, APITimeoutError } from '@traderspost/sdk'

const key = crypto.randomUUID() // or one derived from your own record of the order

try {
    return await client.orders.create({ id, body, idempotencyKey: key })
} catch (error) {
    if (error instanceof APIConnectionError || error instanceof APITimeoutError) {
        // Same request, same key: the answer to the first call, or the first call's refusal; never a second order.
        return await client.orders.create({ id, body, idempotencyKey: key })
    }

    throw error
}
```

## The HTTP answer

A call answers the model, not the HTTP response. To read how the API answered (the status, the headers such as the rate limit, the request id to quote when you ask for help, and whether a repeated write was answered from its saved result by its `Idempotency-Key`), pass `onResponse` to `createClient` for every call, or in the options of one call. What it throws after a write is raised as an `ApiError` with the idempotency key and the outcome of the write (yours is its `cause`, except of an operation whose answer holds a secret, such as `rotateWebhook`: then only its class is named): a success is reported as outcome unknown with the code `on_response_failed`, and a refusal keeps its status, code, problem and request id. What it throws after a read or a preview comes out unchanged:

```ts
await client.orders.create({ id, body }, { onResponse: info => console.log(info.replayed, info.requestId) })
```

`info` has `status`, `headers`, `requestId`, `replayed` (the `Idempotent-Replayed` header), `method` and `url`. It is called once per call, for failures too.

A call that fails gives you an error that carries the status, the headers and the request id (see Errors).

## Decimals

Money, quantities and prices are decimal strings on the wire and stay strings in every answer, so no digit is rounded or lost (`"190.45"`). The API takes a plain decimal in a request: digits, an optional minus sign and a fraction, no exponent. JavaScript has no exact decimal type, so a request takes the string as well: `quantity: '10.5'`. A `number` does not compile for a decimal field.

Do not build an amount from a binary float: `0.1 + 0.2` is not `0.3`.

## Streaming

Streaming gives you real-time **quotes, orders and positions** over WebSockets, as typed messages. It speaks the protocol of the
[streaming guide](https://docs.traderspost.io/docs/developer-resources/public-api-streaming), and a stream only reads: it never places,
changes or cancels an order. Decimals are strings, as everywhere in the SDK.

The API has two endpoints, one for market data and one for trading, and the token needs the scope of each one you use:

| Endpoint | Carries | Scope |
|---|---|---|
| market | `quotes` | `stream:market` |
| trading | `orders` and `positions` | `stream:trading` |

A **session** (`POST /v1/streaming/sessions`) lists the endpoints your token may use with one single-use **ticket** for each, the
`accounts` it can carry (with the `channels` each may receive) and the `limits` of your plan. The SDK opens a session for every connection,
connects each socket with its ticket, subscribes, and opens only the sockets your subscriptions need: quotes use the market endpoint,
orders and positions the trading endpoint. A plan allows a few connections for each endpoint (the `limits` of the session say how many), and
a newer connection beyond that closes the oldest with `4409`.

`client.stream()` is an async iterator of typed events, and it keeps itself connected for hours. It opens the sockets your subscriptions need, each with its own loop.

```ts
import { createClient, StreamClosedError } from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN. The API is https://api.traderspost.io, which is production: pass baseUrl to point elsewhere.
const client = createClient()

async function main(): Promise<void> {
    // Quotes come from the market endpoint; the stream opens what it needs and keeps itself connected.
    const stream = client.stream({
        subscriptions: [
            {
                channels: ['quotes'],
                symbols: ['AAPL', 'MSFT'],
                minIntervalMs: 250,
            },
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

[`examples/stream-quotes.ts`](examples/stream-quotes.ts) streams quotes, and [`examples/stream-orders.ts`](examples/stream-orders.ts) streams orders and positions; CI compiles both.

**Which WebSocket.** On Node.js the stream uses the optional package `ws` when it is installed (`npm install ws`), and sends the ticket
as an `Authorization` header. Otherwise it uses the global `WebSocket` (Node.js 22+, Bun, Deno, browsers) and sends the ticket as the
subprotocol `ticket.<ticket>`; you can also pass any other implementation as `webSocket`. Node.js 20 has no global one: without `ws`,
`start()` and the loop fail with a `StreamUnavailableError` that says to install it. Install `ws` on Node.js: the global `WebSocket`
hides the handshake's status and headers, so with it every refused handshake looks like a failed connection. The stream then retries
with its own back-off, a 401 or 403 included, without ending, and the server's `Retry-After` is not available. A browser has only the
global one. With `ws` a refusal with 4xx ends the stream and `Retry-After` is honoured.

**Events.** Each event has a `type` you can switch on, and every server message has the `endpoint` it came on (`'market'` or
`'trading'`). Messages are named and typed like the REST answers: camelCase (`connectionAccountId`, `brokerSlug`, `asOf`; the wire's
underscores, documented on the
[Stream messages](https://docs.traderspost.io/docs/developer-resources/public-api-reference/streaming) page, are converted), times are `Date`,
decimals are strings, and the `order` of an `order` message (the wire's `data`, with the `event` that happened and the `fill`) and the `quote` of a quote message are the same `Order` and `Quote` that
`client.orders.get()` and `client.quotes.get()` return. The `position` of a `position` message is a `PositionChange` (`symbol`, `assetClass`, `side`, `quantity`, `closed`, `averageEntryPrice`, null when the broker does not say), not a full `Position`; the items of a `positions` snapshot are full `Position`s. An order's `status` is `OrderStatus` (constants such as
`OrderStatus.Filled`, and a type that is the known values or any other string), so a status a broker adds later is kept as it is.
`quote`, `order`, `position`, `snapshot`, `account.status`, `source.status`, `access.changed`, `subscribed`, `error` and `goodbye` are
typed; an enum the API grows keeps its unknown values. A message of a type this version does not know, or a frame that is not JSON,
is an `unknown` event with the `raw` value: it never ends the stream. The `state` of `account.status` and `source.status` is `'connecting'`, `'open'`, `'reconnecting'` or `'closed'`, and any other string a later gateway adds. The stream adds its own events, named `stream.*` (below).

**Callbacks instead of a loop.** `stream.on('quote', event => ...)` (or `'*'`) and `await stream.start()`, which resolves when the stream
ends and rejects with the error that ended it.

### Subscriptions

A subscription names what to watch:

- `quotes` take `symbols`, and optionally `minIntervalMs`: at most one quote of a symbol in that many milliseconds (the latest one).
- `orders` and `positions` take the `accounts` to follow, and can be narrowed by asset class and, for orders, by event.
- `accounts` is `"all"` (the default, accounts added later included) or a list of connection account ids.
- `sources` are TradersPost's own market data feeds (`massive`, `traderspost`: the `hello` lists them) for `quotes`. They are not accounts,
  they need no account at all, and naming only `sources` leaves `accounts` out.

Every subscription is sent again after each reconnect, so you subscribe once. A subscription over the limits of your plan is refused.

The gateway limits how fast commands may arrive, so the SDK paces what it sends: more than 15 subscriptions take a moment to start (100
take about 11 seconds), and so they do again after a reconnect. Those already accepted deliver meanwhile.

A subscription is an object in `subscriptions`: `{ channels: ['quotes'], symbols: ['AAPL'], minIntervalMs: 250, accounts: 'all', sources: ['massive'] }`, or `{ channels: ['orders', 'positions'] }`. More can be added while the stream runs with `stream.subscribe({ ... })`, which returns a handle with `unsubscribe()`.

### TradersPost Paper accounts

A TradersPost Paper account is an account like any other, and it **streams quotes only**: its `channels` are `["quotes"]`, there is no
orders or positions stream for it, and naming it for them is refused by the gateway with `insufficient_scope`. A token whose only streamable
account is a Paper account (with `stream:market`) therefore gets a **market-only session**: the market endpoint, no trading endpoint. Its
quotes arrive tagged with the Paper account's id, for `accounts` `"all"` or for its id. `sources` stay available to name TradersPost's own
feeds. For orders and positions, stream a broker account that carries them (a broker's own paper account works), or poll the REST API
for the Paper account.

A subscription to orders or positions on a session with no trading endpoint (the token lacks `stream:trading`, or none of its accounts
carries orders and positions) is never retried: the stream ends at once, without connecting, with an error that says the session has no
trading endpoint. A token with only `stream:trading` and no account that streams orders or positions has no session at all: the API
answers `422` `no_streamable_accounts`.

```ts
// A Paper-only token: a market-only session whose accounts list the Paper account (quotes only).
const stream = client.stream({
    subscriptions: [{ channels: ['quotes'], symbols: ['AAPL'], accounts: 'all' }],
})

for await (const event of stream) {
    if (event.type === 'quote') {
        // event.source.connectionAccountId is the Paper account's id.
        console.log(event.source.connectionAccountId, event.data.symbol, event.data.last)
    }
}
```

To read TradersPost's own feeds without naming an account, use `sources` instead: `{ channels: ['quotes'], symbols: ['AAPL'], sources: ['massive'] }`
(the `hello` event lists the ids).

A subscription to `orders` or `positions` on a session with no trading endpoint ends the stream with a `StreamClosedError` for the `trading` endpoint (`cause: 'no-scope'` on `stream.closed`).
When only `stream.subscribe()` asked for that endpoint (no subscription in `options.subscriptions` did) and something else is subscribed,
the endpoint ends alone: the same `stream.closed` event, its subscriptions are dropped, and the rest of the stream goes on.

### Staying connected

You read messages; the stream does the rest, for each socket on its own:

- **A new session for every connection**, because a ticket works once. It connects with the subprotocol `traderspost.v1` and the ticket,
  waits for `hello`, and subscribes. The market and the trading socket that connect together share one session request (it holds a ticket
  for each endpoint); a reconnect always opens a session of its own.
- **It notices a dead connection**: a `ping` every 20 seconds, and 60 seconds with nothing received end the socket and reconnect.
- **It renews the session** (about 15 minutes long) with `reauthorize` three minutes before it ends, using a new session's ticket, without
  dropping the socket. A renewal that fails is not asked again at once: the socket ends with its session and the reconnect opens the next.
- **It reconnects with a back-off**: before attempt `n` it waits `min(30 s, 1 s * 2^n)` plus up to a second of jitter, and starts again
  from the first wait only after a connection stayed up for 30 seconds. It never waits less than one second, even after a clean
  close, a `goodbye` of 0 ms or a `Retry-After` of 0, so a server that closes at once cannot make a tight loop. `goodbye.reconnect_after_ms`
  (with jitter) and the `Retry-After` of a refused session or handshake (seconds or a date, honored in full up to an hour) can only make the
  wait longer. Closing the stream ends a wait at once.
- **It tells you what it does**: every SDK reports a reconnect in its own messages, so a stream that cannot connect is never silent.

Delivery is at most once and there is no replay. After every reconnect the trading stream begins with new **snapshots** of orders and
positions: replace what you hold with a snapshot, do not merge it (a large state arrives in chunks that share a `seq`). Quotes have no
snapshots: the next quote replaces the last. Each order and position event carries a `seq` that rises by one for each account and stream,
so a `seq` that skips means you missed something: ask for new snapshots.

The stream adds its own events, named `stream.*`; `stream.reconnecting`'s `attempt` counts from 1:

| Event | When |
|---|---|
| `stream.connected` | An endpoint said `hello` (`reconnected` is true after a drop). After a reconnect, replace what you hold with the snapshots that follow. |
| `stream.reconnecting` | A connection ended and the stream waits `delayMs` before it tries again (`code`, `reason`, and the `error` when the session or the connection could not be opened; a failing token provider's own error is its `cause`). |
| `stream.closed` | An endpoint stopped for good: `cause` is `access-removed` (close 4403), `protocol-error` (4400), `idle` (4410 with nothing subscribed), `replaced` (4409), `no-scope`, `session-refused`, `subscription-refused` (the server refused the last subscription) or `handshake-refused` (the WebSocket handshake was refused with a 4xx). |
| `stream.gap` | You read too slowly and `dropped` events were lost; the endpoint reconnects for fresh snapshots. |
| `stream.renewal_failed` | The session could not be renewed; the socket ends with its session and the stream reconnects. |

`stream.resync(subscription?)` asks for new snapshots after a gap in `seq`. The quotes and the trading endpoint share one session request at a connect and at a renewal, and a renewal that fails is not asked again before the next session, except when your token provider failed: it is asked again after a back-off.
A `Retry-After` of a refused session or handshake is waited in full (up to an hour), and never less than the back-off of that attempt.

After `access.changed` the stream goes on with the accounts that are left, and an account that comes back must be subscribed again.

### Close codes and refusals

| Close | Means | The stream |
|---|---|---|
| `4403` | access removed (a revoked token, a lost scope) | stops with an error, no retry |
| `4400` | protocol error | stops with an error, no retry |
| `4410` | idle: nothing subscribed, or no ping answered | reconnects while you have a subscription there; otherwise ends that endpoint (a new subscribe opens it again, unless it was the last one and the stream has ended) |
| `4409` | a newer connection of yours replaced this one | stops with an error (both endpoints, when one stream carries both), unless you ask to reconnect: two programs that share a token would otherwise replace each other for ever |
| any other (`1006`, `4401`, `4408`, `4429`, `4500`, `4503`, `4509`...) | the connection ended | reconnects with the back-off, new session |

A session the API refuses with any 4xx but 408 and 429 (a revoked token, a missing scope, streaming not enabled, no streamable account),
and a WebSocket handshake refused with such a 4xx, end the stream with that error: asking again gets the same answer. A 429, a 5xx, a
refused connection and a lost one are waited out and tried again. The one exception is a handshake refused with `401` (an expired or used
ticket): it gets one more try with a fresh session, a second `401` in a row ends the stream, and a connection that reached `hello` gives the
retry back.

A subscription the server refuses (an `error` in answer to a subscribe) ends the stream with that error when it leaves nothing to watch: no
accepted and no pending subscription. While another subscription is live, the refusal arrives as a message and the stream goes on. Either way the
error says which subscription was refused.

- Closes `4403` and `4400` are fatal: the loop throws a `StreamClosedError` after the events before it (`closeCode`, `endpoint`). Every error that stops one endpoint, these and the ones below, ends both at once.
- A subscription the server refuses (an `error` event) when no other one is accepted or waiting throws a `StreamSubscriptionRefusedError`, a `StreamClosedError`: `subscriptionId` (the `id` of the `StreamSubscription`; those of `options.subscriptions` are numbered from 1), `channels` and the server's `code` say which and why. While another subscription is live, the refusal is only the `error` event.
- A refused session throws the usual `AuthenticationError` or `PermissionDeniedError` (or the error of its status).
- A WebSocket handshake refused with a 4xx (seen with the `ws` package) ends the stream with a `StreamClosedError` whose `status` is the HTTP status; 408 and 429 wait and reconnect.
- Close `4410` (idle) reconnects an endpoint that has a subscription; one with none ends quietly, and a new `subscribe` opens it again while the other endpoint keeps the stream running. When it was the last one the stream has ended: create a new one.
- Close `4409` (a newer connection replaced this one) throws a `StreamReplacedError`, a `StreamClosedError`, after the events before it, and ends both endpoints. `start()` rejects with it too, and the `stream.closed` event carries it in `error`. Pass `reconnectOnReplaced: true` to reconnect instead.

### Slow readers

Quotes are conflated by design: you get the latest quote of a symbol, not every tick (ticks of one symbol within about 16 ms arrive as the
latest, and `minIntervalMs` paces them further). Between the socket and your code there is a bounded queue of 1000 messages.
Orders, positions and snapshots are never dropped silently. A reader that stays far behind is handled by the server, which sends only the latest quote
of each symbol and, at a backlog of about 2 MiB, closes the socket with `4509`; the stream reconnects and the snapshots bring you up to date.

Events wait in a queue: each endpoint may leave `maxQueue` (default 1000) data events unread. Quotes are conflated: an unread quote of a symbol is replaced by a newer one for the same subscriptions (never across a subscription or connection event), so a slow reader sees the latest value and never a backlog. Orders, positions and snapshots are never replaced; if they pile up to the bound all the same, the unread data of that endpoint is dropped, a `stream.gap` event says so, and the endpoint reconnects to receive snapshots. Nothing is lost silently.

### Closing

Close the stream when you are done: it closes the sockets, ends every wait and releases its tasks or threads. Closing it twice
is safe. The SDK never writes a ticket or a token to an error message, a message or a log.

`await stream.close()` ends the stream (it cancels the timers, the back-off waits and a session being opened). So does leaving the `for await` loop with `break`, and aborting the `signal` option.

### Another gateway, your own certificate authority

`client.stream({ gatewayUrl: 'wss://relay.internal:8443' })` connects to your gateway instead of the one the session names: its scheme, host and port replace those
of each session address, and `http` and `https` mean `ws` and `wss`. A path on the gateway URL is kept as a prefix of the session address's path
(`/stream/market`), the way the path of `baseUrl` is for REST: `wss://proxy.example/tp` reaches `/tp/stream/market`, and a trailing slash makes no double slash. A value with a query,
credentials, a fragment or another scheme throws a `ConfigurationError` at once. `webSocket` takes any class like the global `WebSocket`, and
`webSocketOptions` is its third constructor argument (with `ws`: `{ ca }`, `{ agent }`) and sends the ticket as the `Authorization`
header, which `ticketIn: 'header' | 'subprotocol'` also sets. The global `WebSocket` takes neither `webSocketOptions` nor a header, so
with `webSocketOptions` or `ticketIn: 'header'` and no `webSocket` the stream uses `ws`, and fails with `StreamUnavailableError` without it. To trust a CA of your own, the simplest way for the stream and for REST
alike is the environment: `NODE_EXTRA_CA_CERTS=/path/ca.pem node app.js` (the global `WebSocket` and `fetch` of Node.js read it). For
one client only, give REST a `fetch` that uses an undici `Agent` (`createClient({ fetch: (url, init) => undiciFetch(url, { ...init,
dispatcher: new Agent({ connect: { ca } }) }) })`) and the stream `webSocket: WebSocket` from `ws` with `webSocketOptions: { ca }`.

### Testing and tuning

`client.stream({ webSocket, clock, random })` takes a `WebSocket` constructor, a clock (`now`, `setTimeout`,
`clearTimeout`) and the randomness of the jitter, so a test runs a stream against a fake gateway without a network or a real wait.
Tuning: `pingIntervalMs` (20000), `silenceTimeoutMs` (60000: a connection that says nothing for that long is dropped), `renewLeadMs`
(180000), `backoffBaseMs` (1000) and `backoffMaxMs` (30000).

## Testing your code

Code that uses the SDK is tested without a network, at one of two levels:

- **Put a double in place of the client**, or of the one group of calls your code uses, and the test decides what each call answers.
- **Keep the real client and replace its transport**: pass your own `fetch` to `createClient` and answer with a `Response`. The SDK's own code (decoding, errors, `retryable`, `outcome_unknown`) then
  runs against the answers you script, and nothing leaves the process.

Whichever you use, a good test double never reaches the network (a test needs no real token: any non-empty string builds a client); answers the
calls the test scripted and fails on any other, so a test never reaches the network by accident; and can answer a call with a failure built the way the
SDK builds one (a status, a code, `retry after`, the `retryable` and `outcome_unknown` advice), so the code that handles a failure is tested too. The SDK never retries, so a scripted failure is one call: a test of your own retry counts the calls itself.

The client is an interface (`TradersPostClient`) of plain objects, one interface a group (`StrategiesResource`, ...), so code that
takes a client can be tested with a stub:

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
by accident, and no cast is needed (`stream` takes what `client.stream()` returns in the test):

```ts
import { fakeClient } from '@traderspost/sdk/testing'

const client = fakeClient({ account: { get: async () => ({ id: '1', name: 'Test' } as AccountDetails) } })
```

To test a failure, make a stub throw an error you build: `new RateLimitError('Too many requests', { status: 429, retryAfter: 2, retryable: true })`.

## Safe trading

- **Preview a write before you send it.** An operation that can be previewed has a `preview` twin that changes nothing and answers
  what the write would do (`client.orders.previewCreate(...)` next to `client.orders.create(...)`); see [Dry runs](#dry-runs).
- **Send your own idempotency key on every order you may repeat.** Every write carries an `Idempotency-Key`: a random one the client
  makes, or yours (`idempotencyKey: "signal-4711"` in the request). The same key and the same request answer the first result and place nothing
  twice (the API keeps a key for 24 hours), so a program that restarts after an unknown outcome repeats the order with the key it
  used. A new call with a new key is a new order.
- **Decimal amounts (quantities, prices) are strings**, so nothing is rounded on the way; see [Decimals](#decimals).
- **Errors are `application/problem+json`** (RFC 9457) with a stable `code` (`error.code`): switch on it, never on
  the message.
- **Do not log webhook URLs or stream tickets.** The object you ask for holds the real value, and what your program logs is up to
  it. Anyone with a webhook URL can send signals to the strategy.
- **The SDK never retries a call.** It sends each call once; the `retryable` and `outcome_unknown` flags of an error are advice for you to act
  on, spelled as the language does (see [Retries and idempotency](#retries-and-idempotency)).

## Versioning

The SDK follows [semantic versioning](https://semver.org): a patch release never changes the API. While it is in preview (`0.x`) a
minor version may change the API, so pin the minor version you use; every release is listed in the releases of the repository.

The API it talks to is versioned in the path (`/v1`), and a new version of this SDK never changes what `/v1` does. `/v1` changes only
in ways that keep working code working: a new member in an answer and a new value of an enumeration are not breaking changes, so the SDK
reads them instead of failing.

A value an enum gets later is passed through as the raw string, which you can send back unchanged.

The package exports `VERSION`.

## Documentation

- [API reference and guides](https://docs.traderspost.io)
- [The `tp` command line](https://github.com/TradersPost/traderspost-cli), for the same API from a terminal

## Licence

Licensed under the [Apache License 2.0](LICENSE).

## About this repository

Most of it is generated by a pinned OpenAPI Generator from the API description and is rewritten on every sync: do not edit
generated files by hand, because a sync replaces them. It is kept in step with the API by pull requests from the TradersPost
team. Report a problem with this SDK by [opening an issue](../../issues); for the API or your account, contact TradersPost support. Security problems: see [SECURITY.md](SECURITY.md).
