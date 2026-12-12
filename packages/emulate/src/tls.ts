import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createSecureContext } from "node:tls";
import type { TlsOptions } from "@emulators/core";

export interface LoadTlsOptionsOptions {
  tlsCert?: string;
  tlsKey?: string;
  portless?: boolean;
  baseUrl?: string;
}

function readPem(label: string, path: string): Buffer {
  const fullPath = resolve(path);
  if (!existsSync(fullPath)) throw new Error(`TLS ${label} file not found: ${fullPath}`);
  try {
    return readFileSync(fullPath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read TLS ${label} file ${fullPath}: ${reason}`);
  }
}

function hasPemMaterial(value: string | Buffer | undefined): value is string | Buffer {
  if (value === undefined) return false;
  return typeof value === "string" ? value.trim().length > 0 : value.length > 0;
}

/**
 * Reads the --tls-cert and --tls-key PEM files into memory.
 * Returns undefined when neither flag is set and throws on a partial pair, a missing or unreadable file,
 * or --portless. An explicit --base-url stays allowed because it only overrides the advertised URL, which
 * a custom reverse proxy or hostname may legitimately serve.
 */
export function loadTlsOptions(options: LoadTlsOptionsOptions): TlsOptions | undefined {
  const { tlsCert, tlsKey, portless } = options;
  if (tlsCert === undefined && tlsKey === undefined) return undefined;
  if (!tlsCert || !tlsKey) throw new Error("Both --tls-cert and --tls-key must be provided to enable HTTPS.");
  if (portless)
    throw new Error(
      "--portless cannot be combined with --tls-cert and --tls-key because portless terminates HTTPS and proxies HTTP to the local listener.",
    );
  const material: TlsOptions = { cert: readPem("certificate", tlsCert), key: readPem("key", tlsKey) };
  return validateTlsOptions(material);
}

/** Returns in-memory TLS material for a programmatic `tls` option, rejecting empty, missing, or invalid cert/key PEM. */
export function validateTlsOptions(tls: Partial<TlsOptions> | undefined): TlsOptions | undefined {
  if (tls === undefined) return undefined;
  const { cert, key } = tls;
  if (!hasPemMaterial(cert) || !hasPemMaterial(key))
    throw new Error("tls requires both cert and key PEM material to enable HTTPS.");
  try {
    createSecureContext({ cert, key });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid TLS certificate or private key: ${reason}`);
  }
  return { cert, key };
}
