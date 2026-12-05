---
name: webauthn
description: Local WebAuthn relying party for passkey registration and sign-in tests. Use when the user needs to test passkey or WebAuthn flows without a browser or hardware key: register a credential, sign in with a scoped or discoverable passkey, list and delete credentials, or drive the flow headlessly with a virtual authenticator. Triggers include "test passkeys", "WebAuthn emulator", "mock WebAuthn", "passkey registration", "passkey sign-in", "createVirtualAuthenticator", "test Touch ID", "test a security key", or any task requiring a local WebAuthn server.
allowed-tools: Bash(npx emulate:*), Bash(curl:*)
---

# WebAuthn Emulator

A standalone reference relying party for WebAuthn. It issues registration and authentication options, verifies attestation and assertion responses, and stores passkeys in memory. Credential payloads use the W3C WebAuthn JSON shapes, with real signature verification and single-use challenges.

It is not an identity provider. It issues no tokens, cookies, or sessions, and it does not manage user accounts. Your app keeps its own session and uses the emulator only to check that a passkey belongs to the user.

## Start

```bash
npx emulate start --service webauthn --port 4016
```

A single selected service otherwise uses the base port, normally 4000. In an all-services run, `webauthn` listens on port 4016.

| What        | URL                              |
| ----------- | -------------------------------- |
| Relying party | `http://localhost:4016`        |
| Credentials | `http://localhost:4016/credentials` |
| Inspector | `http://localhost:4016/?tab=try` |

Programmatically:

```typescript
import { createEmulator } from "emulate";

const webauthn = await createEmulator({
  service: "webauthn",
  port: 4016,
  seed: { webauthn: { rp_id: "localhost" } },
});
```

Always use `http://localhost:<port>`, never `127.0.0.1`. W3C WebAuthn requires a domain relying party ID, and the emulator rejects IP literals for `rp_id`.

## Routes

| Method   | Path                     | Body                                          | Response                                   |
| -------- | ------------------------ | --------------------------------------------- | ------------------------------------------ |
| `POST`   | `/register/options`      | `{ "username": "ada" }`                       | `PublicKeyCredentialCreationOptionsJSON`   |
| `POST`   | `/register/verify`       | `RegistrationResponseJSON`                    | `Passkey`                                  |
| `POST`   | `/authenticate/options`  | `{ "username": "ada" }` or `{}`               | `PublicKeyCredentialRequestOptionsJSON`    |
| `POST`   | `/authenticate/verify`   | `AuthenticationResponseJSON`                  | `Passkey`                                  |
| `GET`    | `/credentials`           | none                                          | `{ "credentials": Passkey[] }`             |
| `DELETE` | `/credentials/:id`       | none                                          | `204`                                      |

Bodies and responses carry no extra envelope: the verify routes take the credential JSON itself, and the passkey routes return the passkey itself. Pass `{}` to `/authenticate/options` for a discoverable credential (usernameless sign-in), or pass a username to scope the request to that user's stored passkeys.

```bash
curl -s -X POST http://localhost:4016/register/options \
  -H 'content-type: application/json' \
  -d '{"username":"ada"}'
```

```bash
curl -s http://localhost:4016/credentials
```

## Register a passkey

```typescript
import { createVirtualAuthenticator } from "@emulators/webauthn";

const emulator = "http://localhost:4016";
const authenticator = createVirtualAuthenticator("http://localhost:3000");

const post = (path: string, body: unknown) =>
  fetch(`${emulator}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((response) => response.json());

const options = await post("/register/options", { username: "ada" });
const registration = await authenticator.create(options);
const passkey = await post("/register/verify", registration);
```

The authenticator's origin is your app's origin, not the emulator's. The emulator checks that origin against `rp_id`, so an app on `http://localhost:3000` verifies against the emulator on `http://localhost:4016`.

Registration options include the user's stored credentials in `excludeCredentials`, so registering a second passkey for the same username throws `InvalidStateError` in the virtual authenticator. Delete the old passkey first, or register with a new authenticator instance.

## Sign in

```typescript
const options = await post("/authenticate/options", { username: "ada" });
const assertion = await authenticator.get(options);
const passkey = await post("/authenticate/verify", assertion);
```

With `{}`, drop the username and let the authenticator pick the first credential it holds for the relying party. Pass a credential ID as the second argument to `get` to choose a specific one.

## Browser inspector and try it

`GET /` serves a browser inspector. `?tab=credentials` lists the stored passkeys and deletes them. `?tab=try` registers and signs in through the browser's WebAuthn API, so Touch ID, Face ID, Windows Hello, an Android hybrid QR code, or a security key completes the ceremony.

Open `http://localhost:<port>/?tab=try`. On `http://127.0.0.1:<port>` the page shows a hostname warning, because WebAuthn rejects IP relying party IDs.

Mounted through `@emulators/adapter-next` or `@emulators/adapter-nuxt`, each service sits under `<mount path>/<service>`, so the default mount puts the inspector at `http://localhost:3000/emulate/webauthn?tab=try`. On `localhost`, `rp_id` defaults to `localhost` and real authenticators work without extra configuration. Without `publicUrl`, the adapter treats the request host as untrusted and refuses non-localhost hosts; set `publicUrl` on the adapter or `rp_id` in the WebAuthn seed config when serving on a custom hostname.

## Use it from an app

The returned passkey is whatever your app stores next to its own user record. A mapper keeps the fields you need:

```typescript
import type { Passkey } from "@emulators/webauthn";

function toAccountState(passkey: Passkey) {
  return {
    username: passkey.username,
    credentialId: passkey.id,
    transports: passkey.transports,
    label: passkey.backed_up ? "Synced passkey" : "Device-bound passkey",
    deviceType: passkey.device_type,
    signCount: passkey.sign_count,
    createdAt: passkey.created_at,
    lastUsedAt: passkey.last_used_at,
  };
}
```

In a browser, the frontend makes the same two calls: it fetches options, converts them with the browser's WebAuthn API and a helper such as `@simplewebauthn/browser`, then posts the JSON response to the matching verify route. The test suite above replaces the browser with `createVirtualAuthenticator`.

## Seed config

```yaml
webauthn:
  rp_id: localhost
```

`rp_id` sets the relying party ID and defaults to the hostname of the advertised `baseUrl`, usually `localhost`. Set it to your app's domain when the app and the emulator share one. IP literals such as `127.0.0.1` are rejected. The block also accepts the usual `port` and `baseUrl` overrides, and any other key fails startup with its path.

The origin in a client response must use `https:`, or `http://localhost` and its `*.localhost` subdomains, and its hostname must equal `rp_id` or be a subdomain of it. The check is structural, so an app on `http://localhost:3000` works against the emulator on `http://localhost:4016` with no configuration: the ports differ, the hostname does not.

In a project config with a `services:` map, the seed goes under `services.<name>.seed`.

## Virtual authenticator

`createVirtualAuthenticator(origin, kind = "passkey")` from `@emulators/webauthn` drives the flow headlessly:

| Kind                     | Attachment       | Transports | Signature counter                |
| ------------------------ | ---------------- | ---------- | -------------------------------- |
| `"passkey"` (default)    | `platform`       | `internal` | Always `0`                       |
| `"security-key"`         | `cross-platform` | `usb`      | Increments on every assertion    |

Use `"passkey"` for Touch ID, Face ID, Android biometrics, and synced passkeys. Use `"security-key"` for a USB hardware key and to exercise counter checks.

- `create(options)` registers a credential from `PublicKeyCredentialCreationOptionsJSON` and returns a `RegistrationResponseJSON`.
- `get(options, credentialId?)` asserts a held credential from `PublicKeyCredentialRequestOptionsJSON` and returns an `AuthenticationResponseJSON`.

Private keys stay inside the authenticator instance; only public keys and signatures are sent. `create` throws `InvalidStateError` when an excluded credential is already registered, and `NotSupportedError` when the request does not offer ES256 (`-7`). `get` throws `NotAllowedError` when no held credential matches the relying party and `allowCredentials` filter.

## Playwright CDP virtual authenticator

In Chromium, attach a virtual authenticator over CDP and let the Try it tab run a real ceremony:

```typescript
import { chromium } from "playwright";

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
const client = await context.newCDPSession(page);

await client.send("WebAuthn.enable");
const { authenticatorId } = await client.send("WebAuthn.addVirtualAuthenticator", {
  options: {
    protocol: "ctap2",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
  },
});

await page.goto("http://localhost:4015/?tab=try");
```

`transport: "internal"` presents a platform authenticator, so registering and signing in on the page complete with no prompt while automatic presence simulation stays on. Remove the authenticator with `WebAuthn.removeVirtualAuthenticator` when the test ends.

Other browser automation tools use the same virtual authenticator protocols:

- **agent-browser:** launch or connect with `--cdp <port>` (for example `agent-browser --args "--remote-debugging-port=9222" open http://localhost:4015/?tab=try`), send `WebAuthn.enable` and `WebAuthn.addVirtualAuthenticator` to the page's CDP WebSocket from `http://127.0.0.1:9222/json`, then drive the page with `agent-browser fill` and `agent-browser click`.
- **Puppeteer:** call `await page.createCDPSession()` and send the same `WebAuthn.enable` and `WebAuthn.addVirtualAuthenticator` commands.
- **Selenium and WebDriver:** use the W3C WebAuthn WebDriver extension (`driver.addVirtualAuthenticator(options)` and `driver.removeVirtualAuthenticator()`), which works across Chromium, Firefox, and Safari WebDriver without CDP.

This drives the browser's WebAuthn implementation and virtual authenticator layer. It does not exercise native macOS, iOS, Windows, or Android biometric prompts, so keep one manual run with a real authenticator when the page changes.

## Errors

Every error uses the same envelope:

```json
{ "error": { "code": "<code_name>", "message": "<message>" } }
```

| Code                    | When                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `invalid_request`       | The body is missing a field or is not a valid WebAuthn JSON payload.                            |
| `challenge_not_found`   | Verification arrives without a pending challenge, or the challenge expired or was already used.  |
| `origin_not_allowed`    | The origin is not `https:` or a `localhost` origin, does not belong to `rp_id`, or the response is cross-origin. |
| `rp_id_mismatch`        | The authenticator data was signed for a different relying party ID.                             |
| `credential_not_found`  | No stored passkey matches the user or the request.                                              |
| `verification_failed`   | The signature, challenge, user handle, or signature counter does not verify.                    |

Challenges expire after five minutes, so call `/register/options` or `/authenticate/options` again before retrying a failed verification.

## Verify

```bash
curl -s http://localhost:4016/credentials | jq
```

The list shows each passkey's id, username, transports, device type, backup state, signature counter, and timestamps.

## Current limits

- One relying party per instance, set by `rp_id`.
- Credentials live in memory. Reset restores the seed, which contains no passkeys.
- The virtual authenticator signs with ES256. The emulator verifies ES256 and RS256 credentials.

## Custom emulators alongside built-ins

Use `npx emulate init --custom inventory` to scaffold a third-party API emulator and test. Register it in `emulate.config.ts` with `defineConfig` from `emulate`, alongside built-in entries such as `{ emulator: "webauthn" }`. Run `npx emulate start --watch` to reload imports and inspect custom state at the printed `/_emulate` URL. Successful reloads reset the run to seed. Existing flat seed configs still work; `--config` selects an explicit file. For authoring and testing third-party API emulators, see https://emulate.dev/docs/custom-emulators.
