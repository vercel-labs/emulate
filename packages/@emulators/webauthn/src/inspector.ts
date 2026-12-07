import { escapeAttr, escapeHtml, renderInspectorPage, type InspectorTab } from "@emulators/core";
import type { Passkey } from "./relying-party.js";

/** The tabs the WebAuthn inspector can show. */
export type WebAuthnInspectorTab = "credentials" | "try";

/** Everything the WebAuthn inspector needs to render a page. */
export interface WebAuthnInspectorOptions {
  tab: WebAuthnInspectorTab;
  credentials: Passkey[];
  rpId: string;
  error?: string;
}

const TABS: InspectorTab[] = [
  { id: "credentials", label: "Credentials", href: "?tab=credentials" },
  { id: "try", label: "Try it", href: "?tab=try" },
];

/** Renders the WebAuthn inspector with the credential table and the browser try-it form. */
export function renderWebAuthnInspector({ tab, credentials, rpId, error }: WebAuthnInspectorOptions): string {
  const body = tab === "try" ? tryView(rpId, error) : credentialsView(credentials, rpId, error);
  return renderInspectorPage("WebAuthn Inspector", TABS, tab, body, "WebAuthn");
}

function rootAttributes(rpId: string, error: string | undefined): string {
  const errorAttribute = error ? ` data-webauthn-error="${escapeAttr(error)}"` : "";
  return `data-webauthn-root data-rp-id="${escapeAttr(rpId)}"${errorAttribute}`;
}

function warningBanner(error: string | undefined): string {
  const hidden = error ? "" : " hidden";
  return `<div class="info-text" data-webauthn-warning role="alert"${hidden}>${escapeHtml(error ?? "")}</div>`;
}

function shortId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 16)}…` : id;
}

function credentialsView(credentials: Passkey[], rpId: string, error: string | undefined): string {
  return `<section class="inspector-section" ${rootAttributes(rpId, error)}>
<h2>Credentials (${credentials.length})</h2>
${warningBanner(error)}
${credentialsTable(credentials)}
<div class="info-text" data-webauthn-status role="status"></div>
<script type="module">${DELETE_SCRIPT}</script>
</section>`;
}

function credentialsTable(credentials: Passkey[]): string {
  if (credentials.length === 0) {
    return '<div class="empty">No passkeys registered yet. Open the Try it tab to register one.</div>';
  }
  const headers = ["Username", "Credential ID", "Type", "Backed up", "Sign count", "Last used", "Actions"];
  const rows = credentials.map((passkey) => {
    const cells = [
      escapeHtml(passkey.username),
      `<span title="${escapeAttr(passkey.id)}">${escapeHtml(shortId(passkey.id))}</span>`,
      escapeHtml(passkey.device_type),
      escapeHtml(passkey.backed_up ? "Yes" : "No"),
      escapeHtml(String(passkey.sign_count)),
      passkey.last_used_at ? escapeHtml(passkey.last_used_at) : "never",
      `<button type="button" class="btn-revoke" data-delete-id="${escapeAttr(passkey.id)}">Delete</button>`,
    ];
    return `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
  });
  const headerHtml = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("");
  return `<div class="inspector-scroll"><table class="inspector-table"><thead><tr>${headerHtml}</tr></thead><tbody>${rows.join("\n")}</tbody></table></div>`;
}

function tryView(rpId: string, error: string | undefined): string {
  return `<section class="inspector-section" ${rootAttributes(rpId, error)}>
<h2>Try it</h2>
${warningBanner(error)}
<label class="checkout-form-label" for="webauthn-username">Username</label>
<input id="webauthn-username" class="checkout-input" type="text" name="username" placeholder="ada" autocomplete="username"/>
<div class="checkout-card-row">
<button type="button" class="inspector-action" data-action="register">Register passkey</button>
<button type="button" class="inspector-action" data-action="authenticate">Sign in with passkey</button>
</div>
<div class="info-text" data-webauthn-status role="status"></div>
<script type="module">${TRY_SCRIPT}</script>
</section>`;
}

const DELETE_SCRIPT = `
const root = document.querySelector("[data-webauthn-root]");
if (root) {
  const base = new URL(location.href);
  base.search = "";
  base.hash = "";
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const endpoint = (part) => {
    const target = new URL(part, base);
    if (target.origin !== location.origin) throw new Error("Refused off-origin request.");
    return target.toString();
  };
  const notice = root.querySelector("[data-webauthn-status]");
  const show = (message) => {
    if (notice) notice.textContent = message;
  };
  const describe = async (response) => {
    try {
      const body = await response.json();
      return body && body.error && body.error.message
        ? body.error.message
        : "Request failed with status " + response.status + ".";
    } catch {
      return "Request failed with status " + response.status + ".";
    }
  };
  root.addEventListener("click", async (event) => {
    const target = event.target;
    const button = target instanceof Element ? target.closest("[data-delete-id]") : null;
    if (!button) return;
    button.disabled = true;
    show("Deleting passkey...");
    try {
      const response = await fetch(endpoint("credentials/" + encodeURIComponent(button.dataset.deleteId)), {
        method: "DELETE",
      });
      if (response.status === 204) {
        location.reload();
        return;
      }
      button.disabled = false;
      show(await describe(response));
    } catch (error) {
      button.disabled = false;
      show(error instanceof Error ? error.message : "The delete request failed.");
    }
  });
}
`;

const TRY_SCRIPT = `
const root = document.querySelector("[data-webauthn-root]");
if (root) {
  const base = new URL(location.href);
  base.search = "";
  base.hash = "";
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const endpoint = (part) => {
    const target = new URL(part, base);
    if (target.origin !== location.origin) throw new Error("Refused off-origin request.");
    return target.toString();
  };
  const warning = root.querySelector("[data-webauthn-warning]");
  const status = root.querySelector("[data-webauthn-status]");
  const usernameInput = root.querySelector("#webauthn-username");
  const buttons = root.querySelectorAll("[data-action]");
  const rpId = root.dataset.rpId || "";
  const serverError = root.dataset.webauthnError || "";
  const showWarning = (message) => {
    if (!warning) return;
    warning.hidden = false;
    warning.textContent = message;
  };
  const showStatus = (message) => {
    if (status) status.textContent = message;
  };
  const setButtonsDisabled = (disabled) => {
    for (const button of buttons) button.disabled = disabled;
  };
  let busy = false;
  const run = async (task) => {
    if (busy) return;
    busy = true;
    setButtonsDisabled(true);
    try {
      await task();
    } finally {
      busy = false;
      setButtonsDisabled(false);
    }
  };
  const fail = (message) => {
    showWarning(message);
    setButtonsDisabled(true);
  };
  const describe = async (response) => {
    try {
      const body = await response.json();
      return body && body.error && body.error.message
        ? body.error.message
        : "Request failed with status " + response.status + ".";
    } catch {
      return "Request failed with status " + response.status + ".";
    }
  };
  const postJson = async (part, payload) => {
    const response = await fetch(endpoint(part), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(await describe(response));
    return response.json();
  };
  const username = () => (usernameInput ? usernameInput.value : "");
  if (serverError) {
    fail(serverError);
  } else {
    const host = location.hostname.toLowerCase();
    const hostAllowed = rpId.length > 0 && (host === rpId || host.endsWith("." + rpId));
    const secureLocal = location.protocol === "https:" || host === "localhost" || host.endsWith(".localhost");
    const supported =
      typeof window.PublicKeyCredential !== "undefined" &&
      typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
      typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function";
    if (!hostAllowed || !secureLocal) {
      fail(
        'This page is served from "' +
          host +
          '". WebAuthn needs a hostname that matches the relying party ID "' +
          rpId +
          '" and a secure context. Open the emulator at http://localhost:<port> or over HTTPS.',
      );
    } else if (!supported) {
      fail(
        "This browser does not support WebAuthn JSON helpers (requires Chrome 129+, Firefox 119+, or Safari 18.4+).",
      );
    } else {
      const register = async () => {
        const name = username();
        if (name.trim().length === 0) {
          showStatus("Enter a username to register a passkey.");
          return;
        }
        await run(async () => {
          showStatus("Waiting for the authenticator...");
          try {
            const options = await postJson("register/options", { username: name });
            const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
            const credential = await navigator.credentials.create({ publicKey: publicKey });
            if (!credential) {
              showStatus("Registration was cancelled.");
              return;
            }
            const passkey = await postJson("register/verify", credential.toJSON());
            showStatus("Registered a passkey for " + passkey.username + ".");
          } catch (error) {
            showStatus(error instanceof Error ? error.message : "Registration failed.");
          }
        });
      };
      const signIn = async () => {
        const name = username();
        await run(async () => {
          showStatus("Waiting for the authenticator...");
          try {
            const options = await postJson(
              "authenticate/options",
              name.trim().length > 0 ? { username: name } : {},
            );
            const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
            const credential = await navigator.credentials.get({ publicKey: publicKey });
            if (!credential) {
              showStatus("Sign in was cancelled.");
              return;
            }
            const passkey = await postJson("authenticate/verify", credential.toJSON());
            showStatus("Signed in as " + passkey.username + ".");
          } catch (error) {
            showStatus(error instanceof Error ? error.message : "Sign in failed.");
          }
        });
      };
      for (const button of buttons) {
        button.addEventListener("click", () => {
          if (button.dataset.action === "register") {
            register();
          } else {
            signIn();
          }
        });
      }
    }
  }
}
`;
