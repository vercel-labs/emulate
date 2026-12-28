# @emulators/twilio

Twilio API emulator for local development and CI. Part of [emulate](https://github.com/vercel-labs/emulate).

```bash
npm install @emulators/twilio
```

Run it through the CLI:

```bash
npx emulate --service twilio
```

The first supported surface includes seeded Account SID/Auth Token credentials, API key credentials, incoming phone numbers, available phone number search, Programmable Messaging, Messaging Services, Verify, basic Voice calls, Conversations REST resources, signed webhooks, simulator routes, and an inspector.

Default local credentials:

```text
TWILIO_ACCOUNT_SID=AC00000000000000000000000000000000
TWILIO_AUTH_TOKEN=twilio_test_auth_token
TWILIO_API_KEY=SK00000000000000000000000000000000
TWILIO_API_SECRET=twilio_test_api_secret
TWILIO_PHONE_NUMBER=+15551234567
TWILIO_VERIFY_SERVICE_SID=VA00000000000000000000000000000000
```

Twilio uses multiple product hosts. When testing with the official Node SDK, use a custom request client that rewrites Twilio hosts to the local emulator. The emulator exposes product-prefixed local routes such as `/verify/v2` and `/messaging/v1`.

Twilio's [magic inputs](https://www.twilio.com/docs/iam/test-credentials) return the same error codes as Twilio's test credentials on `Messages.json`, `Calls.json`, and `IncomingPhoneNumbers.json`. For example, a message to `+15005550001` returns HTTP 400 with error `21211`, and a message to `+15005550002` returns error `21612`. `+15005550006` is a valid `From` without a seeded phone number.

Number searches through `GET /2010-04-01/Accounts/{AccountSid}/AvailablePhoneNumbers/{CountryCode}/Local.json`, `Mobile.json`, and `TollFree.json` return seeded `available_phone_numbers` entries for the requested country and type. Without a seed, local `US` and `CA` searches return generated numbers in the fictional 555-0100 to 555-0199 range, so an app can search for a number and then buy it with `POST /2010-04-01/Accounts/{AccountSid}/IncomingPhoneNumbers.json`.

For SMS and OTP tests, the seeded Verify Service uses code `123456`. Test runners can also read the latest local code with `GET /_twilio/simulate/verification-code?To=...&ServiceSid=...` using Basic auth. Inbound SMS webhooks are simulated with `POST /_twilio/simulate/inbound-message`, using an assigned Messaging Service `inbound_request_url` before falling back to the phone number `sms_url`. Outbound delivery transitions are simulated with `POST /_twilio/simulate/message-status`.

No real SMS, voice, carrier, compliance, billing, or SendGrid traffic is performed.
