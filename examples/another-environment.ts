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
