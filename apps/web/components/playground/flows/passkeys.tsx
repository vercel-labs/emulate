"use client";

import { useEffect, useState } from "react";
import {
  cardClass,
  fieldClass,
  hintClass,
  labelClass,
  mutedClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/playground/ui";
import { getEmulator, resetEmulator, type Emulator } from "@/lib/playground/runtime";

interface PasskeyRecord {
  id: string;
  username: string;
  transports: string[];
  device_type: "singleDevice" | "multiDevice";
  backed_up: boolean;
  sign_count: number;
  created_at: string;
  last_used_at: string | null;
}

interface WebAuthnJsonApi {
  parseCreationOptionsFromJSON(options: PublicKeyCredentialCreationOptionsJSON): PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON(options: PublicKeyCredentialRequestOptionsJSON): PublicKeyCredentialRequestOptions;
}

type Support = "checking" | "supported" | "unsupported";

const JSON_HEADERS = { "Content-Type": "application/json" };

/** Returns the browser's WebAuthn JSON helpers, or null when this browser cannot run a passkey ceremony. */
function webAuthnApi(): WebAuthnJsonApi | null {
  if (typeof window === "undefined" || !window.isSecureContext) return null;
  if (typeof PublicKeyCredential === "undefined") return null;
  const api = PublicKeyCredential as unknown as Partial<WebAuthnJsonApi>;
  if (typeof api.parseCreationOptionsFromJSON !== "function" || typeof api.parseRequestOptionsFromJSON !== "function") {
    return null;
  }
  return api as WebAuthnJsonApi;
}

/** Describes a failed request or a cancelled biometric prompt in one plain sentence. */
function messageOf(err: unknown): string {
  if (err instanceof DOMException && err.name === "NotAllowedError") {
    return "The passkey prompt was cancelled or timed out. Try again.";
  }
  return err instanceof Error ? err.message : "Something went wrong. Try again.";
}

/** Builds the error the emulator returned, falling back to its status code when the body has no message. */
async function emulatorError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  return new Error(body?.error?.message ?? `The emulator returned ${response.status}.`);
}

async function requestJson<T>(emulator: Emulator, path: string, init: RequestInit): Promise<T> {
  const response = await emulator.fetch(path, init);
  if (!response.ok) throw await emulatorError(response);
  return (await response.json()) as T;
}

async function requestOk(emulator: Emulator, path: string, init: RequestInit): Promise<void> {
  const response = await emulator.fetch(path, init);
  if (!response.ok) throw await emulatorError(response);
}

async function listCredentials(emulator: Emulator): Promise<PasskeyRecord[]> {
  const response = await emulator.fetch("/credentials");
  if (!response.ok) throw await emulatorError(response);
  const body = (await response.json()) as { credentials?: PasskeyRecord[] };
  return body.credentials ?? [];
}

/** Guided passkey registration and sign-in through the WebAuthn emulator, with the stored credentials it returns. */
export function PasskeysFlow() {
  const [support, setSupport] = useState<Support>("checking");
  const [credentials, setCredentials] = useState<PasskeyRecord[] | null>(null);
  const [username, setUsername] = useState("ada");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const api = webAuthnApi();
    void (async () => {
      try {
        const emulator = await getEmulator("webauthn");
        const stored = await listCredentials(emulator);
        if (!active) return;
        setSupport(api ? "supported" : "unsupported");
        setCredentials(stored);
      } catch (err) {
        if (!active) return;
        setSupport(api ? "supported" : "unsupported");
        setCredentials([]);
        setError(messageOf(err));
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await task();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  function register() {
    if (username.trim().length === 0) {
      setError("Enter a username to register a passkey.");
      return;
    }
    const name = username;
    void run(async () => {
      const emulator = await getEmulator("webauthn");
      const api = webAuthnApi();
      if (!api) throw new Error("This browser cannot create a passkey.");
      const options = await requestJson<PublicKeyCredentialCreationOptionsJSON>(emulator, "/register/options", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ username: name }),
      });
      const publicKey = api.parseCreationOptionsFromJSON(options);
      const credential = await navigator.credentials.create({ publicKey });
      if (!(credential instanceof PublicKeyCredential)) throw new Error("The browser did not create a passkey.");
      const passkey = await requestJson<PasskeyRecord>(emulator, "/register/verify", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(credential.toJSON()),
      });
      setCredentials(await listCredentials(emulator));
      setNotice(`Registered a passkey for ${passkey.username}.`);
    });
  }

  function signIn() {
    const name = username.trim().length > 0 ? username : "";
    void run(async () => {
      const emulator = await getEmulator("webauthn");
      const api = webAuthnApi();
      if (!api) throw new Error("This browser cannot use a passkey.");
      const options = await requestJson<PublicKeyCredentialRequestOptionsJSON>(emulator, "/authenticate/options", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(name ? { username: name } : {}),
      });
      const publicKey = api.parseRequestOptionsFromJSON(options);
      const credential = await navigator.credentials.get({ publicKey });
      if (!(credential instanceof PublicKeyCredential)) throw new Error("The browser did not return a passkey.");
      const passkey = await requestJson<PasskeyRecord>(emulator, "/authenticate/verify", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(credential.toJSON()),
      });
      setCredentials(await listCredentials(emulator));
      setNotice(`Signed in as ${passkey.username} (sign count ${passkey.sign_count}).`);
    });
  }

  function remove(id: string) {
    void run(async () => {
      const emulator = await getEmulator("webauthn");
      await requestOk(emulator, `/credentials/${encodeURIComponent(id)}`, { method: "DELETE" });
      setCredentials(await listCredentials(emulator));
    });
  }

  function reset() {
    void run(async () => {
      resetEmulator("webauthn");
      const emulator = await getEmulator("webauthn");
      setCredentials(await listCredentials(emulator));
      setNotice("Cleared every stored passkey.");
    });
  }

  const supported = support === "supported";

  return (
    <div className="flex flex-col gap-6">
      {support === "unsupported" && (
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
        >
          <p className="font-medium">Passkeys are not available in this browser.</p>
          <p className="mt-1">
            WebAuthn needs HTTPS or localhost and a modern browser: Chrome 129+, Firefox 119+, or Safari 18.4+.
          </p>
        </div>
      )}

      <section data-flow-step="passkeys" className={`${cardClass} flex flex-col gap-4`}>
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold text-neutral-900 dark:text-neutral-100">Try passkeys</h2>
          <p className={mutedClass}>Register a passkey for this site, then sign in without a password.</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="passkey-username" className={labelClass}>
            Username
          </label>
          <input
            id="passkey-username"
            type="text"
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            disabled={busy}
            className={fieldClass}
          />
          <p className={hintClass}>
            Registration needs a username. Leave it blank when signing in to use a discoverable passkey.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={register} disabled={busy || !supported} className={primaryButtonClass}>
            Register passkey
          </button>
          <button type="button" onClick={signIn} disabled={busy || !supported} className={secondaryButtonClass}>
            Sign in with passkey
          </button>
        </div>
        {error && (
          <p
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
          >
            {error}
          </p>
        )}
        {notice && (
          <p
            data-flow-result
            aria-live="polite"
            className="rounded-md border border-neutral-200 bg-neutral-50 p-3 text-sm text-neutral-800 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-200"
          >
            {notice}
          </p>
        )}
      </section>

      <section aria-label="Stored credentials" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold text-neutral-900 dark:text-neutral-100">
            Stored credentials ({credentials?.length ?? 0})
          </h2>
          {credentials && credentials.length > 0 && (
            <button type="button" onClick={reset} disabled={busy} className={secondaryButtonClass}>
              Reset
            </button>
          )}
        </div>
        {credentials === null && <p className={mutedClass}>Loading stored passkeys...</p>}
        {credentials?.length === 0 && (
          <p className={mutedClass}>No stored passkeys yet. Register one above and it appears here.</p>
        )}
        {credentials && credentials.length > 0 && (
          <ul className={`${cardClass} divide-y divide-neutral-200 dark:divide-neutral-800`}>
            {credentials.map((passkey) => (
              <li
                key={passkey.id}
                className="flex flex-wrap items-start justify-between gap-3 py-3 first:pt-0 last:pb-0"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <p className="text-sm font-medium text-neutral-900 dark:text-neutral-100">{passkey.username}</p>
                  <p title={passkey.id} className="truncate font-mono text-xs text-neutral-500 dark:text-neutral-400">
                    {passkey.id}
                  </p>
                  <p className={hintClass}>
                    {passkey.device_type} · {passkey.backed_up ? "Backed up" : "Not backed up"} · sign count{" "}
                    {passkey.sign_count}
                  </p>
                  <p className={hintClass}>Last used: {passkey.last_used_at ?? "Never"}</p>
                </div>
                <button
                  type="button"
                  onClick={() => remove(passkey.id)}
                  disabled={busy}
                  aria-label={`Delete passkey for ${passkey.username}`}
                  className={secondaryButtonClass}
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
