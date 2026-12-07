import type { ConsoleService } from "./types";

const headers = { "Content-Type": "application/json" };

/** Ready-made WebAuthn requests for the request console: passkey registration, sign-in, credentials, and the inspector. */
export const webauthn: ConsoleService = {
  name: "webauthn",
  label: "WebAuthn",
  description:
    "Standalone WebAuthn relying party for passkey registration, discoverable and scoped sign-in, and credential management.",
  variables: [
    {
      name: "credential_id",
      label: "Credential id",
      hint: "Filled in when you run List credentials after registering a passkey in the Passkey sign-in flow or browser inspector.",
    },
  ],
  groups: [
    {
      title: "Registration",
      presets: [
        {
          label: "Start registration",
          description: "Start registration: issues a single-use challenge and WebAuthn creation options for a user.",
          method: "POST",
          path: "/register/options",
          headers,
          body: JSON.stringify({ username: "ada" }, null, 2),
        },
      ],
    },
    {
      title: "Authentication",
      presets: [
        {
          label: "Start discoverable sign-in",
          description:
            "Start discoverable sign-in: issues a usernameless passkey challenge with no allowCredentials list.",
          method: "POST",
          path: "/authenticate/options",
          headers,
          body: JSON.stringify({}, null, 2),
        },
        {
          label: "Start scoped sign-in",
          description:
            "Start scoped sign-in: limits authentication to credentials already registered for ada (returns 404 until a passkey is registered).",
          method: "POST",
          path: "/authenticate/options",
          headers,
          body: JSON.stringify({ username: "ada" }, null, 2),
        },
      ],
    },
    {
      title: "Credentials",
      presets: [
        {
          label: "List credentials",
          description: "Lists the stored passkeys and keeps the id of the first one in credential_id.",
          method: "GET",
          path: "/credentials",
          captures: { credential_id: "credentials.0.id" },
        },
        {
          label: "Delete credential",
          description: "Removes the credential named by credential_id from the relying party.",
          method: "DELETE",
          path: "/credentials/{{credential_id}}",
        },
      ],
    },
    {
      title: "Browser inspector",
      presets: [
        {
          label: "Credentials page",
          description: "Renders the Credentials inspector HTML page, which lists stored passkeys and deletes them.",
          method: "GET",
          path: "/?tab=credentials",
        },
        {
          label: "Try it page",
          description:
            "Renders the interactive Try it HTML page, which runs a real passkey ceremony through the browser's WebAuthn API.",
          method: "GET",
          path: "/?tab=try",
        },
      ],
    },
  ],
};
