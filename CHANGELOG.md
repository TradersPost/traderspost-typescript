# Changelog

What changed in this SDK, newest first.

## Unreleased

### 2026-12-24 (API description 0cbb87a8ad0e)

**Breaking changes**

- An async response callback is awaited or refused, never ignored: TypeScript and Python's `AsyncClient` now await it, and its failure fails the call. Python's `Client` refuses a coroutine function, and C# refuses an `async void` lambda for `OnResponse`, `ConfigureWebSocket` and `AddTradersPost` with an `ArgumentException`.
- A base URL with credentials, a query or a fragment is refused: The client, and the OAuth helpers for a query or a fragment, raise a configuration error instead of using such an address. Use an `http` or `https` address with a host; the token is the only credential sent.
- A 409 with no readable code leaves a write of unknown outcome: Such an answer may mean that the first call with this key is still running or was applied. Read the state, or repeat the call with the same idempotency key, never a new one.
- A success answer that holds no object is an error, on a read too: An empty, `null` or otherwise unusable 2xx body raises the SDK's error instead of being returned as an empty result. For a write the outcome is unknown.
- A write the API calls unknown or kept is unknown on any status, 429 too: A write whose answer says `outcome_unknown: true` or carries `Idempotency-Key-Kept: true` is now of unknown outcome and not retryable on any status, a 429 included. Read the state, or repeat the call with the same idempotency key.
- The SDK no longer follows a redirect: An order, its idempotency key, the token and a stream ticket are never sent to another address: a 3xx is an error, on a REST call or a stream handshake. Turn redirects off in an HTTP client you pass yourself.
- The error your own HTTP client raised is no longer kept whole: It can quote the request, and with it your token. The message names its class; `cause` holds only the errno code in TypeScript, is not set for a failed write in Ruby, and `getPrevious()` is a `TransportError` in PHP, so match on the SDK's own error instead.
- A write your own HTTP client fails without an answer is of unknown outcome: Your HTTP client may have sent the request more than once, so the SDK no longer takes its error as proof that nothing was sent, and does not advise a retry. Read the state, or repeat the call with the same idempotency key, never a new one.
- A webhook rotation answered without the new URL raises secret_not_replayed: A repeated idempotency key leaves the new URL out of the answer, which could come back as a blank address or a decoding error. Read the URL with the get-webhook call and do not rotate again; in Swift, a `switch` over every `TradersPostError.Kind` needs `.secretNotReplayed`.
- A response callback that throws after a write raises an SDK error: The error keeps the idempotency key and says whether the write may have been applied; Ruby raises `CallbackError`. What the callback threw is the cause, except where the answer holds a secret, so catch the SDK's error rather than your own exception.
- TypeScript: a null filter on a write is refused: A `null` `symbols`, `assetClasses`, `assetClass` or `mode` was dropped, which could widen a cancel to every order. It now raises `InvalidArgumentError`: leave the member out to not filter by it.
- TypeScript: stream message types match what the server sends: `grantVersion` is a number, the goodbye `reason` lists `going_away` and `session_expired` instead of `restart`, and `ClosedEvent.cause` no longer has `closed`.
- A token or header outside printable ASCII is refused before anything is sent: A token or user agent suffix with such a character is refused when the client is built, and an idempotency key or per-call header when the call is made, so a header is never dropped or cut and no error quotes the token.

**Fixed**

- A stream account id in upper case is accepted: The server compares ids exactly and answered `not_found`. The SDK now sends them in lower case.
- Closing a stream no longer hangs on a slow server or token provider: Closing drops the socket or cancels the session request that is under way instead of waiting for it.
- A write whose answer is cut off is of unknown outcome: When the connection breaks before an answer is whole, the error says so and keeps the idempotency key. Read the state, or repeat the call with that key, never a new one.
- An id that is empty, "." or ".." is refused before anything is sent: Such an id would have made the call reach another route. The call now raises the invalid-argument error and sends nothing.
- Errors no longer carry an answer that holds a secret: An error about a success answer with a webhook URL, stream tickets or OAuth tokens has no body, and no message quotes the text of a successful answer. A refused gateway, proxy or redirect address is not repeated where it may hold a password.
- An idle close reconnects while something is subscribed: A stream closed with 4410 ended even though it still had a subscription, so its updates stopped. It now reconnects, and ends only when nothing is subscribed.
- Joining a connected stream no longer takes the whole stream down: A later subscribe to an endpoint the session has no address for ends only that subscription while another is live. A token provider that fails for a joining endpoint is asked again.
- An error answer of an unexpected shape raises the SDK's own error: Valid JSON with a field of the wrong type, as a proxy might send, or JSON nested very deeply could raise a raw language error without the idempotency key. It is now an ordinary SDK error that says whether the outcome is unknown.
- A quotes subscription without symbols is refused at once: The server refuses it, with or without `sources`. The SDK now says so when the subscription is made or added.
- A stream stops asking for an account whose access was removed: After `access.changed`, or a `hello` that no longer lists an account, the account is taken out of the subscriptions that are sent again. Subscribe it again if it comes back.
- Many subscriptions are no longer refused for arriving too fast: A stream sends 15 commands at once, then one every 125 ms, the pace the server accepts. A hundred subscriptions take about 11 seconds to start, and again after a reconnect.
- A stream survives a session answer or message it cannot read: A session call answered 408, cut off or unreadable is asked again or fails with the SDK's own error. A session answer, and in Ruby, TypeScript, C# and Java a message, over 1 MiB is no longer read into memory.
- New tokens are kept when the connection breaks after the answer: A token answer that arrived whole is used, so a rotated refresh token is not lost and you do not have to sign in again.
- The call's timeout covers the token provider: A token provider that hangs no longer holds a call for ever: the call fails with a timeout and nothing is sent.
- listAll raises ApiError for a page without pagination: A successful list answer that has no `pagination` now raises `ApiError` with the code `unexpected_response`. Before, `listAll` raised a plain `TypeError`.
- TypeScript: class instances work as options, and instanceof across builds: Getters and inherited members of options and requests are read, so a key or filter is not silently left out. `instanceof` matches errors from both the ESM and the CommonJS build.
- An error answer that cannot be unpacked keeps its status: A compressed error body that cannot be unpacked no longer hides the status of the answer behind a connection or decoding failure. After a 5xx of that kind a write is of unknown outcome and not retryable, also with `Retry-After`.
- Printing a model no longer shows a webhook URL or a stream ticket: Debug and string output masks both. The properties, and in most languages their JSON, still hold the values, so do not log those.

### 2026-12-22 (API description 0cbb87a8ad0e)

**Breaking changes**

- An aborted write raises an SDK error that keeps its idempotency key: Aborting a write after it was sent now throws an APIConnectionError with idempotencyKey, outcomeUnknown: true and the abort as its cause, not the AbortError. Aborted reads, and calls aborted before they are sent, throw as before.
- TypeScript and Python: a wholly refused stream now raises an error: When the server refuses a subscription and no other one is accepted or waiting, the stream ends with `StreamSubscriptionRefusedError`, which names it. It used to stay open and silent. While another subscription is live, the error is only a message.
- TypeScript: a replaced stream now throws StreamReplacedError: A stream closed with 4409 (replaced by a newer connection) used to end quietly. The loop now throws `StreamReplacedError` (a `StreamClosedError`), `start()` rejects with it and both endpoints end; `reconnectOnReplaced: true` still reconnects.

**New**

- Sign in with OAuth: the helpers for every step: Every SDK now has the OAuth authorization code flow with PKCE that the API supports: build the authorization request, read the redirect (state and issuer checked), trade the code for tokens, renew them, read the server's settings and register an app. Public apps and apps with a secret both work, scopes are typed, a refusal is an `OAuthError` with its code, status and wait, and every address must be `https`. The helpers need no token or client, and the SDK does not store or renew tokens for you.
- Positions have a current price; option positions and orders name their contract: A position now has `current_price`, null when the broker gives none. An option position has `underlying_symbol`, `strike_price`, `option_type` and `expiration_date`, and an option order and its legs add `underlying_symbol` and `strike_price`. All are null for anything that is not an option, and streamed orders and positions carry them too.
- TypeScript and Python: give the client a function that returns the token: `tokenProvider` (`token_provider` in Python) is called before every request and streaming session, so an OAuth token can be renewed while your program runs. Pass it or `token`, never both. A provider that fails stops the call before anything is sent. A stream that never connected ends with the error; a connected one asks again.

**Fixed**

- A 409 idempotency_in_progress on a write is an unknown outcome: That answer does not say whether the first call was applied, so the error now reports outcome unknown and carries the key. Do not place the order again under a new key: with Retry-After, wait and repeat with the same key, otherwise read the state first.
- A null member of an order is left out of the request: A member set to null (`stopPrice: null`, `stop_price=None`, `SetStopPriceNull()`) was sent as null, so repeating an order with its idempotency key could be refused as a different request. Null members of order and position requests are no longer sent.
- A huge or negative Retry-After is read safely: A `Retry-After` is read as at most ten years, so a hostile number can no longer overflow a duration or fail the call, and a negative value is no advice at all. The error still carries the wait for you to read.
- A short stream session is no longer renewed in a tight loop: A session that lasts less than the renewal lead, or looks that way because your clock is ahead, is renewed after half the time left, and never sooner than ten seconds.
- A subscription made while the stream connects is sent once: subscribe() called after the socket opened and before the server's `hello` sent the subscription twice. It is now sent once, after `hello`.
- The token provider examples never send a spent refresh token again: They forget the refresh token before they send it and keep the new tokens in memory before they store them, so a failed refresh or store never revokes the sign-in.
- TypeScript: a 4403 or 4400 close ends the whole stream at once: With quotes and orders on one stream, the error of removed access (4403) or a protocol error (4400) waited until the other endpoint ended too. Both endpoints now end at once and the `StreamClosedError` is thrown after the events before it.
- TypeScript: an install from a folder or a git URL can be imported: `npm install` of the source installed a package with no built files. The source now builds itself; npm 12 needs the steps in the README. An install from the npm registry is unchanged.
- TypeScript and Python: an empty id and an answer without a result raise: A call with an empty id is refused before anything is sent. A write answered with a 2xx that carries no result raises an error with the idempotency key and an unknown outcome, instead of returning nothing or an error without them.
- TypeScript and Python: an answer that says the outcome is unknown is believed: `outcomeUnknown` (`outcome_unknown`) is now true for a write whenever the API's problem body says so, whatever the status. A read and a preview are never unknown.
- TypeScript and Python: a TLS error after sending is an unknown outcome: A write cut off by a TLS error other than an untrusted certificate is no longer reported as not sent: it may have been applied, so `outcome_unknown` is true and `retryable` false. Read the state, or repeat it with the same idempotency key.
- TypeScript and Python: errors and printed clients never show the token: A token holding a line break, or from a provider any control character, is refused before any call, so no HTTP library error can repeat it, and printing a TypeScript client no longer shows the token.
- TypeScript: a refused stream ends both endpoints at once: With quotes and orders on one stream, the error of a refused session or WebSocket handshake waited until the other endpoint ended too. Both endpoints now end at once and the error is thrown after the events before it.
- TypeScript: register an OAuth app without a client id: `clientId` is now optional on `new OAuth()`, since `register()` is how you get one. The calls that need it say so when it is missing.
- TypeScript and Ruby: a token with a line break is never printed: A token that starts (TypeScript) or ends (Ruby) with a line break could appear in the error of the HTTP library. Ruby now trims a token and refuses one with a line break inside it; TypeScript refuses one that starts with a line break.
- subscribe() right after start() no longer reconnects forever: Calling subscribe() before the stream had found its WebSocket opened session after session without ever connecting. The subscription is now sent once the stream connects.
- An unreadable answer to a write is an API error with its idempotency key: A successful status with a body the SDK cannot read (HTML, cut off, the wrong shape) now raises ApiError with code unexpected_response, the idempotency key and outcome unknown, not a parser error. A preview's outcome is not unknown.
- Unsubscribing before the server answers is no longer ignored: An unsubscribe made before the `subscribed` answer arrived did nothing on the server. It is now sent as soon as the answer brings the subscription's id.

### 2026-12-21 (API description e01f41e68979)

**Breaking changes**

- The path of gatewayUrl is a prefix of the stream path: A gatewayUrl such as wss://proxy.example/tp now reaches /tp/stream/market, the way the path of baseUrl is kept for REST. It used to throw a ConfigurationError; a query, credentials or a fragment still do.
- An idempotency key on a read or a preview is refused: A read and a preview have no idempotencyKey option, and one passed anyway throws an InvalidArgumentError before anything is sent. A preview also no longer sends an Idempotency-Key header.
- A header the SDK owns in a call's headers is refused: Naming Authorization, Content-Type, Accept, User-Agent or Idempotency-Key in the headers of a call now throws an InvalidArgumentError before anything is sent. It used to be skipped without a word.
- TypeScript request types are named after the call that takes them: Each request type is now named after the group and the method of the call: `OrdersCreateRequest` for `client.orders.create`, `PositionsCloseRequest` for `client.positions.close`, `OptionsListStrikesRequest` for `client.options.listStrikes`, `ConnectionsEnableManyRequest` for `client.connections.enableMany`. They used to carry the name of the generated operation, such as `CreateConnectionAccountOrderRequest`. Rename the imports of request types in your code.
- ValidationError (422) is no longer a kind of BadRequestError (400): Each status has its own class directly under ApiError, so `catch` for `BadRequestError` no longer also catches a 422. Catch `ValidationError` for it.

**New**

- Install the SDK from its package registry: The README and the documentation now install the SDK from its registry (`pip install traderspost`, `npm install @traderspost/sdk`, `composer require traderspost/sdk`, `gem install traderspost`, `cargo add traderspost`, a Maven dependency on `io.traderspost:traderspost-sdk`, `dotnet add package TradersPost`, and `go get` for Go), instead of from a checkout of the repository.
- Five runnable examples, one for each job: The examples are now quickstart, dry-run-order, another-environment, stream-orders and stream-quotes, all compiled by CI and shown in the README.

**Fixed**

- The description says a preview takes no Idempotency-Key: The description of the `dry_run` parameter and of the `Idempotency-Key` header now say that a preview changes nothing and reserves no key, so there is no key to send with it. The behaviour of the API and the SDK methods is unchanged.
- Streams hold long queues without slowing down: Reading a long queue of events no longer takes longer with every event, and a stream converts its message names faster.

### 2026-12-21 (API description 9b82f676c0e3)

**New**

- TradersPost Paper accounts stream quotes: A TradersPost Paper account now streams quotes like any other account: it is listed in the session's accounts with the quotes channel, and its quotes arrive tagged with its id. With the market scope a session opens even when no account carries orders or positions, with only the market endpoint. Orders and positions still need a broker account that streams.

**Fixed**

- The READMEs match the code: The README of each SDK is corrected where it described something the code no longer does: supported versions, error classes, streaming helpers and links to the documentation.
- A stream asking for orders without a trading endpoint ends at once: When the session has no trading endpoint, a stream that asks for orders or positions now ends with a clear error straight away, even when a quotes subscription is running, instead of holding the error until the quotes end.

