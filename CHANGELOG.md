# Changelog

What changed in this SDK, newest first.

## Unreleased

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

