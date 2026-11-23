# TinLynk Connect

Connect is a local gateway for configured inference providers.

## Local access

Connect binds only to `127.0.0.1` or `::1` and requires authentication on every route.
Start Connect, then create a separate token for each client:

```bash
tlconnect auth create token-name
tlconnect auth list
tlconnect auth rotate token-name
tlconnect auth revoke token-name
```

Creation and rotation print the new token once; store it securely in the client and do not commit it or paste it into logs.
Only a hash is retained by Connect, so a lost token must be rotated.
Rotation invalidates the previous token for that name.
Revocation and rotation take effect without restarting Connect and cancel that token's active requests and streams.
Other clients' tokens are unaffected.
Token management requires a running Connect process and communicates through local IPC; there is no HTTP secret-management route.
Only one Connect process can manage the local token registry at a time, and all named tokens have the same permissions.
Token names contain 1 to 64 letters, digits, dots, underscores, or hyphens, and must start with a letter or digit.
If startup reports that the IPC socket is in use, stop the other Connect process; if it is a stale socket after an abnormal exit, inspect it and remove it only after confirming no authority is running.
An existing single-token credential is invalidated on startup rather than migrated.
If a token registry write fails, Connect disables authentication and cancels active requests; restart it and verify token state.
If an IPC response is lost, the operation may have completed; verify the token list before retrying and rotate any token whose value was lost.
OpenAI-compatible clients send their token as a bearer token; Anthropic-compatible clients may send it in `x-api-key`.
Configure the SDK with an `Authorization: Bearer` header containing its token.
A token in an environment variable is accessible to the process and its children; use appropriate local process isolation.
Client tokens protect against clients without a token, not a compromised user account.

## Provider secrets

`system:name` references a secret in the OS credential store.
On macOS this uses Keychain; on Linux it requires `secret-tool` and an unlocked Secret Service.
Windows is not yet supported; there is no plaintext fallback.
An `env:NAME` reference instead uses an environment variable in the Connect process.

To set a provider secret without putting its value in command arguments or shell history, use a protected input source, for example in Bash:

```bash
read -rs -p 'Provider key: ' PROVIDER_KEY; printf '\n'
printf %s "$PROVIDER_KEY" | tlconnect secret set my-provider-key
unset PROVIDER_KEY
```

Remove a secret with `tlconnect secret delete my-provider-key`.
The CLI does not print stored provider secrets.
The HTTP secret-write route has been removed.

To migrate an existing plaintext secrets file, run `tlconnect secret import /path/to/secrets.json` and remove `secrets.storagePath` from the configuration before starting Connect.
Import validates the file first, but an OS store failure can leave an explicitly reported partial import.
The old plaintext file is not deleted automatically; after verifying the imported credentials, remove it yourself using your normal secure handling procedure.

## Canonical TinLynk chat

`POST /v1/chat` accepts ordered `text`, `tool_call`, and `tool_result` parts.
Send the exact `PROTOCOL_VERSION` in `X-TinLynk-Protocol-Version`; Connect returns that value and rejects unsupported versions.
Non-streaming requests return an assistant `Message` JSON object; streaming requests return SSE `ChatStreamEvent` objects and terminate with `done` or `error`.
Canonical request and message `metadata` are app-local annotations: Connect does not forward them to providers or log them by default.
They cannot carry provider continuation state.

Canonical requests use OpenAI Responses for OpenAI, Anthropic Messages for Anthropic, and Chat Completions for OpenAI-compatible and Ollama providers.
Anthropic models must configure `limits.max_output_tokens`.

## Harness facades

- `POST /v1/chat/completions` forwards to OpenAI, OpenAI-compatible, and Ollama providers.
- `POST /v1/responses` forwards to OpenAI providers.
- `POST /v1/messages` forwards to Anthropic providers, preserving the relevant Anthropic headers and query parameters.
- `GET /v1/models` provides OpenAI-compatible model discovery; `GET /v1/models?limit=...` provides configured Anthropic aliases.
- `GET /v1/catalog/models` returns configured TinLynk metadata.

Provider-native facade payloads are passed through as native formats, so their provider-specific metadata behavior is not the canonical metadata rule.
Live Copilot, Codex, and Claude Code compatibility is not yet verified.

## Timeouts and retries

Each provider's `defaults.timeout_seconds` is a total deadline for an upstream request, including response streaming; the default is 120 seconds.
`defaults.max_retries` is an integer from 0 to 10 and defaults to 0.
Connect retries only HTTP 429 responses before returning a response, honors `Retry-After`, and will not wait past the deadline.
Ambiguous network failures and timeouts are not retried, and a response is never restarted after streaming begins.
Disconnecting the client cancels its upstream request; SDK callers may pass an `AbortSignal`.

## Configuration

Connect reads `~/.tinlynk/connect/config.yaml` by default; use `tlconnect --config ./tinlynk.connect.yaml` to select another file.
A missing config is created with empty providers and models.

```yaml
server:
  host: 127.0.0.1
  port: 8730

providers:
  openai:
    type: openai
    enabled: true
    base_url: "https://api.openai.com/v1"
    auth:
      type: bearer
      secret_ref: "system:my-provider-key"
    defaults:
      timeout_seconds: 120
      max_retries: 2

models:
  gpt-5-mini:
    provider: openai
    model_name: "gpt-5.4-mini"
    capabilities: [chat, streaming]
```

See `../examples/tinlynk.connect.yaml` for a larger example.
