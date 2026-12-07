# @emulators/webauthn

A local WebAuthn relying party and virtual authenticator for development and tests. The service issues registration and authentication options, verifies attestation and assertion responses, and stores passkeys in memory. The authenticator produces real ES256 registration and assertion responses that `@simplewebauthn/server` verifies, with no browser, hardware key, or network involved.

Part of [emulate](https://github.com/vercel-labs/emulate), local drop-in replacement services for CI and no-network sandboxes.

## Install

```bash
npm install @emulators/webauthn
```

## WebAuthn service

```bash
npx emulate start --service webauthn --port 4016
```

A single selected service otherwise uses the base port, normally 4000. In an all-services run, `webauthn` listens on port 4016.

| Method   | Path                     | Body                                          | Response                                   |
| -------- | ------------------------ | --------------------------------------------- | ------------------------------------------ |
| `POST`   | `/register/options`      | `{ "username": "ada" }`                       | `PublicKeyCredentialCreationOptionsJSON`   |
| `POST`   | `/register/verify`       | `RegistrationResponseJSON`                    | `Passkey`                                  |
| `POST`   | `/authenticate/options`  | `{ "username": "ada" }` or `{}`               | `PublicKeyCredentialRequestOptionsJSON`    |
| `POST`   | `/authenticate/verify`   | `AuthenticationResponseJSON`                  | `Passkey`                                  |
| `GET`    | `/credentials`           | none                                          | `{ "credentials": Passkey[] }`             |
| `DELETE` | `/credentials/:id`       | none                                          | `204`                                      |
| `GET`    | `/`                      | none                                          | HTML inspector (`?tab=credentials`, `?tab=try`) |

Credential payloads use the W3C WebAuthn JSON shapes with no extra envelope. A username scopes authentication to that user's passkeys; `{}` requests a discoverable credential for usernameless sign-in.

The service is a reference relying party, not an identity provider. It issues no tokens, cookies, or sessions, and it does not manage user accounts. An application keeps its own session.

```bash
curl -s -X POST http://localhost:4016/register/options \
  -H 'content-type: application/json' \
  -d '{"username":"ada"}'

curl -s http://localhost:4016/credentials
```

### Browser inspector

`GET /` serves a browser page for trying passkeys by hand. `?tab=credentials` lists the stored passkeys and deletes them. `?tab=try` registers and signs in through the browser's WebAuthn API, so Touch ID, Face ID, Windows Hello, an Android hybrid QR code, or a security key completes the ceremony.

Open `http://localhost:<port>/?tab=try`. On `http://127.0.0.1:<port>` the page shows a hostname warning, because WebAuthn rejects IP relying party IDs.

Errors use one envelope:

```json
{ "error": { "code": "<code_name>", "message": "<message>" } }
```

| Code                   | When                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `invalid_request`      | The body is missing a field or is not a valid WebAuthn JSON payload.                            |
| `challenge_not_found`  | Verification arrives without a pending challenge, or the challenge expired or was already used.  |
| `origin_not_allowed`   | The origin is not `https:` or a `localhost` origin, does not belong to `rp_id`, or the response is cross-origin. |
| `rp_id_mismatch`       | The authenticator data was signed for a different relying party ID.                             |
| `credential_not_found` | No stored passkey matches the user or the request.                                              |
| `verification_failed`  | The signature, challenge, user handle, or signature counter does not verify.                    |

Challenges expire after five minutes and are single use.

### Seed config

```yaml
webauthn:
  rp_id: localhost
```

`rp_id` sets the relying party ID and defaults to the hostname of the advertised `baseUrl`, usually `localhost`. It rejects IP literals such as `127.0.0.1`. Origins must use `https:`, or `http://localhost` with any `*.localhost` subdomain, and their hostname must equal `rp_id` or be a subdomain of it. The check is structural, so an app on `http://localhost:3000` works against the emulator on `http://localhost:4016` with no configuration. The block also accepts the usual `port` and `baseUrl` overrides, and any other key fails startup with its path.

Always use `http://localhost:<port>`, never `127.0.0.1`: W3C WebAuthn requires a domain relying party ID.

## Virtual authenticator

```ts
import { createVirtualAuthenticator } from "@emulators/webauthn";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";

const origin = "https://example.com";
const rpID = "example.com";
const authenticator = createVirtualAuthenticator(origin);

const registrationOptions = await generateRegistrationOptions({
  rpName: "Example",
  rpID,
  userName: "ada@example.com",
});

const registration = await authenticator.create(registrationOptions);
const registered = await verifyRegistrationResponse({
  response: registration,
  expectedChallenge: registrationOptions.challenge,
  expectedOrigin: origin,
  expectedRPID: rpID,
});
if (!registered.verified) {
  throw new Error("Registration failed");
}

const authenticationOptions = await generateAuthenticationOptions({
  rpID,
  allowCredentials: [{ id: registered.registrationInfo.credential.id }],
});

const assertion = await authenticator.get(authenticationOptions);
const verified = await verifyAuthenticationResponse({
  response: assertion,
  expectedChallenge: authenticationOptions.challenge,
  expectedOrigin: origin,
  expectedRPID: rpID,
  credential: registered.registrationInfo.credential,
});
```

`createVirtualAuthenticator(origin, kind)` returns an object with two methods:

- `create(options)` registers a credential from `PublicKeyCredentialCreationOptionsJSON` and returns a `RegistrationResponseJSON`.
- `get(options, credentialId?)` asserts a held credential from `PublicKeyCredentialRequestOptionsJSON` and returns an `AuthenticationResponseJSON`. Pass a credential ID to choose a specific held credential.

## Authenticator kinds

| Kind | Attachment | Transports | Flags | Signature counter |
| --- | --- | --- | --- | --- |
| `"passkey"` (default) | `platform` | `internal` | UP, UV, BE, BS | Always `0` |
| `"security-key"` | `cross-platform` | `usb` | UP, UV | Increments on every assertion |

Use `"passkey"` to emulate Touch ID, Face ID, Android biometrics, and synced platform passkeys. Use `"security-key"` to emulate a USB hardware key and to exercise signature counter checks.

## Behavior

Credentials live in the authenticator instance. Private keys never leave it, and nothing is sent over the network.

`create` throws `InvalidStateError` when an excluded credential is already registered for the relying party, and `NotSupportedError` when the request does not include the ES256 algorithm (`-7`).

`get` picks the first eligible credential in creation order, or the credential ID you pass. It throws `NotAllowedError` when no held credential matches the relying party and `allowCredentials` filter.

The authenticator signs with the configured origin and the relying party ID in the request. It does not check that the two match, so tests can produce wrong-origin and wrong-relying-party responses and confirm that the server rejects them.
