# Changelog

What changed in this SDK, newest first.

## Unreleased

### 2026-12-21 (API description 9b82f676c0e3)

**New**

- TradersPost Paper accounts stream quotes: A TradersPost Paper account now streams quotes like any other account: it is listed in the session's accounts with the quotes channel, and its quotes arrive tagged with its id. With the market scope a session opens even when no account carries orders or positions, with only the market endpoint. Orders and positions still need a broker account that streams.

**Fixed**

- The READMEs match the code: The README of each SDK is corrected where it described something the code no longer does: supported versions, error classes, streaming helpers and links to the documentation.
- A stream asking for orders without a trading endpoint ends at once: When the session has no trading endpoint, a stream that asks for orders or positions now ends with a clear error straight away, even when a quotes subscription is running, instead of holding the error until the quotes end.

