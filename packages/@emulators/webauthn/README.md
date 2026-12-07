# @emulators/webauthn

A virtual WebAuthn authenticator for local development and tests. It produces real ES256 registration and assertion responses that `@simplewebauthn/server` verifies, with no browser, hardware key, or network involved.

Part of [emulate](https://github.com/vercel-labs/emulate), local drop-in replacement services for CI and no-network sandboxes.

## Install

```bash
npm install @emulators/webauthn
```

## Usage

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
