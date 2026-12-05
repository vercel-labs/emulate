# @emulators/expo

Expo Push Service emulation: send single messages, batches, and gzip bodies, read tickets and receipts, inject failures, replay seeded flakiness, and assert what each device was sent. No notification leaves the machine.

Part of [emulate](https://github.com/vercel-labs/emulate), local drop-in replacement services for CI and no-network sandboxes.

## Install

```bash
npm install @emulators/expo
```

## Endpoints

- `POST /--/api/v2/push/send` sends one message object or an array. Each `to` may be a token or an array of tokens. The response is `{ "data": [ticket, ...] }`, one ticket per recipient in request order, except that a single message object sent to a single recipient gets `{ "data": ticket }`, as Expo documents.
- `POST /--/api/v2/push/getReceipts` takes `{ "ids": [...] }` and returns `{ "data": { "<id>": receipt } }`. Unknown ids are left out.
- `GET /inbox` lists what was sent.

Request bodies may be gzip or deflate compressed, as `expo-server-sdk` does above 1 KiB.

### What the service answers

| Case | Answer |
| --- | --- |
| Well-formed token | `ok` ticket with a UUID id, `ok` receipt |
| Malformed token | error ticket, `details.error` is `DeviceNotRegistered`, no id |
| Payload over 4096 bytes | error ticket, `MessageTooBig` |
| Device marked `registered: false` | `ok` ticket, error receipt `DeviceNotRegistered` |
| Missing or mistyped field | `400 VALIDATION_ERROR` |
| More than 100 recipients | `400 PUSH_TOO_MANY_NOTIFICATIONS` |
| Tokens from two seeded projects in one request | `400 PUSH_TOO_MANY_EXPERIENCE_IDS` |
| More than 1000 receipt ids | `400 PUSH_TOO_MANY_RECEIPTS` |
| `accessToken` set and no matching bearer token | `401 UNAUTHORIZED` |
| Body over 2 MiB on the wire | `413 PAYLOAD_TOO_LARGE` |
| Decompressed body over 4 MiB | `413 PAYLOAD_TOO_LARGE` |

Request errors use the Expo shape, `{ "errors": [{ "code", "message" }] }`. The recipient limit counts tokens after expanding `to` arrays, which matches `chunkPushNotifications` in `expo-server-sdk`.

## Point the SDK at the emulator

`expo-server-sdk` reads `EXPO_BASE_URL` once, when it is imported:

```ts
import { createEmulator } from "emulate";

const push = await createEmulator({ service: "expo", port: 4015 });
process.env.EXPO_BASE_URL = push.url;
const { default: Expo } = await import("expo-server-sdk");
```

For raw `fetch`, call `${push.url}/--/api/v2/push/send`.

## Seed config

```yaml
expo:
  seed: 42                       # ids and variant order repeat for the same seed
  accessToken: my-expo-token     # optional: require Authorization: Bearer <token>
  devices:
    - token: ExponentPushToken[alice-phone]
      project: "@acme/app"
      platform: ios
    - token: ExponentPushToken[alice-old-phone]
      registered: false          # receipt says DeviceNotRegistered
  failures:
    - id: gone
      match: { token: "ExponentPushToken[bob-phone]" }
      fail: { at: receipt, error: DeviceNotRegistered }
    - id: flaky
      match: { channelId: reminders }
      fail:                      # a list cycles in a seed-shuffled order
        - { at: ok }
        - { at: ok }
        - { at: ticket, error: MessageRateExceeded }
    - id: throttle
      times: 2                   # only the first two matching recipients
      fail: { at: request }      # 429 TOO_MANY_REQUESTS for the whole request
```

`devices` is optional. A device row matters only for `registered: false` and for `project`.

When `accessToken` is set, the push and receipt routes require the `Authorization: Bearer <token>` header, matched exactly: a bare token without the scheme, or a credential with anything after it, is refused with `401 UNAUTHORIZED`. The `/_expo/*` control routes and `/inbox` are local control and UI routes and do not ask for it.

### Failure rules

A rule has an optional `id`, a `match`, an optional `times`, and `fail`. The first rule that matches a recipient and still has budget decides it. Malformed tokens and oversized payloads never reach the rules and do not spend a hit.

`match` keys, all of which must hold: `token` (exact), `title` and `body` (substring), `channelId` (exact), `data` (each listed key equals the same key of the message `data`).

`fail` is one fault or a list. A list cycles through one order that the seed shuffles, so the same `seed` replays the same sequence on every run and a different seed changes it. Fault shapes:

- `{ at: ok }` lets the message through. Use it to build a failure rate.
- `{ at: ticket, error, message? }` returns an error ticket with `details.error` set to `DeviceNotRegistered`, `MessageTooBig`, `MessageRateExceeded`, `MismatchSenderId`, or `InvalidCredentials`.
- `{ at: receipt, error, message? }` returns an `ok` ticket and an error receipt.
- `{ at: request, status?, code?, message? }` fails the whole request and records no messages. The default is `429 TOO_MANY_REQUESTS`, which `expo-server-sdk` retries with backoff.

## Assertions

Everything the service accepted is recorded, in order.

```ts
import { getExpoStore, sentTo, sentMessages } from "@emulators/expo";

sentTo(store, "ExponentPushToken[alice-phone]"); // messages for one token
sentMessages(store);                             // every recipient record
```

Each record has `token`, `message` (as sent, with `to` narrowed to that token), `ticket`, `receipt`, `request_id`, and `index`.

Over HTTP, for tests that run the emulator as a process:

- `GET /_expo/messages` with optional `token`, `title`, `body` (substring), and `status` (`ok` or `error`) query filters
- `GET /_expo/requests` lists every call that reaches `/--/api/v2/push/send` and `/--/api/v2/push/getReceipts`, including rejected and unauthorized ones, with status and error code; `403` answers from the Host and Origin guards, `/_expo/*` control calls, and `/inbox` reads are not recorded
- `GET /_expo/rules` and `PUT /_expo/rules` with `{ "failures": [...] }` read and replace the rules and zero their hit counts
- `POST /_expo/devices` with `{ "token", "registered", "project", "platform" }` adds a device or updates the stored one, keeping any field the body omits
- `POST /_expo/reset` restores the seeded devices and rules and clears the record

Browser origin checks cover every route, preflight included. A page served from another site gets `403` and no `Access-Control-Allow-Origin` header. Every request is judged first by the address it was sent to: a request addressed to a host name that is neither loopback, an IP literal, nor the configured base URL is refused with `403`, with or without an `Origin` header, because a browser omits `Origin` on a same-origin read and a rebound page would otherwise read the response. Callers without an `Origin` header (your app, a test process, `curl`) are answered without CORS headers, and a page on this machine is answered with its own origin rather than a wildcard. `/_expo/*` control routes answer only the address the emulator was reached on, so a page on another local port cannot reset or reprogram it, while `/inbox` and the push routes also answer such a page. A base URL the emulator derived from an incoming request is not a trusted host, so pass `--base-url` when clients reach the service under another name.

Programmatic helpers: `setDeviceRegistered(store, token, registered)`, `addFailure(store, rule)`, `resetExpo(store)`.

## Limits

- Receipts are available immediately and never expire. The real service makes them available after a delay and clears them after 24 hours.
- Request bodies are capped at 2 MiB on the wire and 4 MiB after decompression, and a larger body answers `413 PAYLOAD_TOO_LARGE` before any JSON is parsed.
- The emulator keeps the most recent 5000 recipient records and 1000 request log entries. Once a cap is reached, the oldest records are dropped first.
- There is no delivery to a device, no APNs or FCM behavior, and no per-device rate limiting. Use failure rules for those.
- Token validation is the same format check `expo-server-sdk` uses. The emulator cannot know whether a token belongs to a real device.
