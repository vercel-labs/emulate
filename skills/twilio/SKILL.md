---
name: twilio
description: Emulated Twilio REST APIs for local development and testing. Use when the user needs to test Twilio Messaging, Verify, Voice, phone numbers, available phone number search, webhooks, status callbacks, inbound SMS simulation, or Twilio SDK integrations without hitting the real Twilio service.
allowed-tools: Bash(npx emulate:*)
---

# Twilio API Emulator

Stateful Twilio REST emulation with seeded accounts, Auth Tokens, API keys, incoming phone numbers, available phone number search, Programmable Messaging, Messaging Services, Verify, basic Voice calls, Conversations REST resources, signed webhooks, local simulator routes, and an inspector.

## Start

Local listeners bind to `127.0.0.1` by default. For access from containers or other machines, pass `--host 0.0.0.0` to the CLI or `hostname: '0.0.0.0'` to `createEmulator`. Configure `--base-url` or `baseUrl` for advertised URLs reachable by those clients.

```bash
npx emulate --service twilio
```

Default URL: `http://localhost:4013` when all services are started, or `http://localhost:4000` when Twilio is the only service.

## Defaults

```text
TWILIO_ACCOUNT_SID=AC00000000000000000000000000000000
TWILIO_AUTH_TOKEN=twilio_test_auth_token
TWILIO_API_KEY=SK00000000000000000000000000000000
TWILIO_API_SECRET=twilio_test_api_secret
TWILIO_PHONE_NUMBER=+15551234567
TWILIO_VERIFY_SERVICE_SID=VA00000000000000000000000000000000
```

## URL Mapping

| Real Twilio URL | Emulator URL |
|-----------------|--------------|
| `https://api.twilio.com/2010-04-01/...` | `$TWILIO_EMULATOR_URL/2010-04-01/...` |
| `https://messaging.twilio.com/v1/...` | `$TWILIO_EMULATOR_URL/messaging/v1/...` |
| `https://verify.twilio.com/v2/...` | `$TWILIO_EMULATOR_URL/verify/v2/...` |

The official Node SDK builds absolute Twilio product URLs. In SDK tests, use a custom request client that rewrites those hosts to the emulator prefixes above.

## Auth

HTTP Basic auth accepts either:

- Account SID and Auth Token
- API Key SID and API Key Secret

Only an `active` account can send messages or place calls. A `suspended` or `closed` account gets HTTP 401 and error `20005`, "Account not active", so you can test account suspension; setting the status back to `active` restores traffic.

## Core Routes

- `GET /2010-04-01/Accounts/{AccountSid}/AvailablePhoneNumbers/{CountryCode}/Local.json` - search local numbers to buy
- `GET /2010-04-01/Accounts/{AccountSid}/AvailablePhoneNumbers/{CountryCode}/Mobile.json` - search mobile numbers to buy
- `GET /2010-04-01/Accounts/{AccountSid}/AvailablePhoneNumbers/{CountryCode}/TollFree.json` - search toll-free numbers to buy
- `POST /2010-04-01/Accounts/{AccountSid}/IncomingPhoneNumbers.json` - buy a number
- `POST /2010-04-01/Accounts/{AccountSid}/Messages.json` - create outbound message
- `GET /2010-04-01/Accounts/{AccountSid}/Messages.json` - list messages
- `POST /2010-04-01/Accounts/{AccountSid}/Calls.json` - create outbound call
- `POST /verify/v2/Services/{ServiceSid}/Verifications` - start verification
- `POST /verify/v2/Services/{ServiceSid}/VerificationCheck` - check verification code
- `POST /conversations/v1/Services/{ServiceSid}/Conversations` - create Conversation
- `POST /conversations/v1/Services/{ServiceSid}/Conversations/{ConversationSid}/Participants` - add participant
- `POST /conversations/v1/Services/{ServiceSid}/Conversations/{ConversationSid}/Messages` - add message
- `POST /_twilio/simulate/inbound-message` - simulate inbound SMS
- `POST /_twilio/simulate/message-status` - simulate message status callback
- `POST /_twilio/simulate/inbound-call` - simulate inbound call

## Number Search

- Searches return `available_phone_numbers` seed entries for the requested country and `type`. `Local.json` returns `local` entries, `Mobile.json` returns `mobile` entries, and `TollFree.json` returns `toll_free` entries.
- Without seed entries for a country and type, local `US` and `CA` searches return 100 generated numbers from the fictional 555-0100 to 555-0199 range, such as `+13065550100` for `AreaCode=306`.
- Without an `AreaCode`, generated `US` numbers use 415 and generated `CA` numbers use 416.
- `AreaCode`, `Contains`, `SmsEnabled`, `MmsEnabled`, `VoiceEnabled`, and `PageSize` filter the results.
- Numbers already bought as incoming phone numbers are left out until released.
- Results use the live API's capability keys `voice`, `SMS`, `MMS`, and `fax`, while seed entries use lower-case keys.
- An invalid `AreaCode` returns HTTP 400 with error `21451`.

## Magic Numbers

Twilio's [magic inputs](https://www.twilio.com/docs/iam/test-credentials) return the same error codes as Twilio's test credentials. Errors use HTTP 400 unless noted, and nothing is created when one is returned.

- `Messages.json` `To`: `+15005550001` returns `21211`, `+15005550002` returns `21612`, `+15005550003` returns `21408`, `+15005550004` returns `21610`, and `+15005550009` returns `21614`.
- `Messages.json` `From`: `+15005550001` returns `21212`, `+15005550007` returns `21606`, and `+15005550008` returns `21611` with HTTP 429.
- `Calls.json` `To`: `+15005550001` returns `21217`, `+15005550002` returns `21214`, `+15005550003` returns `21215`, and `+15005550004` returns `21216`.
- `Calls.json` `From`: `+15005550001` returns `21212`.
- `IncomingPhoneNumbers.json`: `PhoneNumber` `+15005550000` returns `21422`, `PhoneNumber` `+15005550001` returns `21421`, `AreaCode` `533` returns `21452`, and `AreaCode` `500` buys `+15005550006`.
- `+15005550006` is a valid `From` for messages and calls without a seeded phone number.
- Unlike Twilio's test credentials, the emulator also accepts owned phone numbers as `From`, sends status callbacks for accepted messages, and applies a magic `To` to SMS only, so `whatsapp:+15005550001` is accepted.

## SMS And OTP Testing

- The seeded Verify Service code is `123456`.
- Use `CustomCode` when creating a Verification to force a per-verification code.
- Use `GET /_twilio/simulate/verification-code?To=...&ServiceSid=...` with Basic auth to fetch the latest local code for an E2E test.
- Use `POST /_twilio/simulate/verification-status` with `VerificationSid` or `To` to force local Verify state.
- Use `POST /_twilio/simulate/inbound-message` to test inbound SMS webhooks.
- Inbound SMS uses an assigned Messaging Service `inbound_request_url` before falling back to the phone number `sms_url`.
- Use `POST /_twilio/simulate/message-status` to test outbound status callbacks.

## Current Limits

No real SMS, MMS, WhatsApp, email, voice, carrier, compliance, billing, SendGrid, Studio, Flex, TaskRouter, Video, Sync, Segment, Conversations SDK websocket behavior, or complete TwiML interpreter behavior is implemented.

## Custom emulators alongside built-ins

Use `npx emulate init --custom inventory` to scaffold a third-party API emulator and test. Register it in `emulate.config.ts` with `defineConfig` from `emulate`, alongside built-in entries such as `{ emulator: "twilio" }`. Run `npx emulate start --watch` to reload imports and inspect custom state at the printed `/_emulate` URL. Successful reloads reset the run to seed. Existing flat seed configs still work; `--config` selects an explicit file. For authoring and testing third-party API emulators, see https://emulate.dev/docs/custom-emulators.
