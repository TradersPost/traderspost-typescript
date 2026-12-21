# Changelog

What changed in this SDK, newest first.

## Unreleased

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

