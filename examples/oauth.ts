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
