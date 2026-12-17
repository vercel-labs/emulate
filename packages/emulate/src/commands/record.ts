import { closeSync, constants, existsSync, fchmodSync, openSync, writeFileSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import { resolve } from "path";
import { stringify as yamlStringify } from "yaml";
import pc from "picocolors";
import { assertPortFree, createRecordingProxy, serve, type ListeningServer } from "@emulators/core";
import { closeHttpServer, waitForListening } from "../api.js";
import { SERVICE_NAMES, SERVICE_REGISTRY, type ServiceName } from "../registry.js";

export interface RecordOptions {
  service: string;
  upstream: string;
  port: number;
  host: string;
  output: string;
  force: boolean;
}

/** Runs a recording proxy for one service until interrupted, then writes the extracted seed config. */
export async function recordCommand(options: RecordOptions): Promise<void> {
  const service = validateService(options.service);
  const host = options.host ?? "127.0.0.1";
  const proxy = createRecordingProxy({ upstream: options.upstream });
  const outputPath = validateOutput(options.output, options.force);
  const loadedSvc = await SERVICE_REGISTRY[service].load();
  const loopbackOnly = isLoopbackBindHost(host);

  await assertPortFree(host, options.port);
  const httpServer = serve({
    fetch: (request) => rejectCrossSiteRequest(request, loopbackOnly) ?? proxy.fetch(request),
    port: options.port,
    hostname: host,
    abortOnClose: true,
  });
  try {
    await waitForListening(httpServer);
  } catch (error) {
    await closeHttpServer(httpServer);
    throw error;
  }

  const hasExtractor = loadedSvc.plugin.extractSeed !== undefined;
  printBanner(
    service,
    listeningUrl(httpServer, host, options.port),
    proxy.redactedUpstream,
    options.output,
    hasExtractor,
  );

  let stopping = false;
  const onSignal = (): void => {
    if (stopping) return;
    stopping = true;
    void finish();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  async function finish(): Promise<void> {
    let exitCode = 0;
    try {
      await closeHttpServer(httpServer);
      await proxy.flush();
      const seed = loadedSvc.plugin.extractSeed?.(proxy.recordings());
      if (seed && Object.keys(seed).length > 0) {
        writeSeedFile(outputPath, yamlStringify({ [service]: seed }), options.force);
        console.log(`\n  ${pc.green("Wrote")} ${options.output}`);
      } else {
        console.log(`\n  ${pc.yellow("No seed data extracted")}${pc.dim(", so nothing was written")}`);
      }
    } catch (error) {
      exitCode = 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`\n  ${pc.red("Could not write")} ${options.output}: ${message}`);
    }
    process.exit(exitCode);
  }
}

function validateService(service: string): ServiceName {
  if (!Object.hasOwn(SERVICE_REGISTRY, service)) {
    throw new Error(`Unknown service: ${service}. Available: ${SERVICE_NAMES.join(", ")}`);
  }
  return service as ServiceName;
}

function validateOutput(output: string, force: boolean): string {
  const path = resolve(output);
  if (!force && existsSync(path)) {
    throw new Error(`Output file already exists: ${output}. Pass --force to overwrite it.`);
  }
  return path;
}

/** Writes the seed config so only the current user can read it, on a fresh write and on a --force overwrite. */
function writeSeedFile(path: string, contents: string, force: boolean): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | (force ? constants.O_TRUNC : constants.O_EXCL);
  const fd = openSync(path, flags, 0o600);
  try {
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeFileSync(fd, contents, "utf-8");
  } finally {
    closeSync(fd);
  }
}

function isLoopbackBindHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "localhost" || bare === "::1" || (isIPv4(bare) && bare.startsWith("127."));
}

/** Rejects cross-site browser requests and DNS-rebinding Host headers before forwarding upstream. */
function rejectCrossSiteRequest(request: Request, loopbackOnly: boolean): Response | undefined {
  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite === "cross-site" || fetchSite === "same-site") {
    return new Response("Cross-site requests to the recording proxy are forbidden", { status: 403 });
  }
  const url = new URL(request.url);
  if (loopbackOnly && !isLoopbackBindHost(url.hostname)) {
    return new Response("Forbidden Host header", { status: 403 });
  }
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) {
    return new Response("Cross-origin requests to the recording proxy are forbidden", { status: 403 });
  }
  return undefined;
}

function listeningUrl(httpServer: ListeningServer, host: string, port: number): string {
  const address = httpServer.address();
  const bound = address && typeof address === "object" ? address.port : port;
  return `http://${displayHost(host)}:${bound}`;
}

function displayHost(host: string): string {
  if (host === "0.0.0.0" || host === "::") return "127.0.0.1";
  return isIPv6(host) ? `[${host}]` : host;
}

function printBanner(service: ServiceName, url: string, upstream: string, output: string, hasExtractor: boolean): void {
  const lines: string[] = [
    "",
    `  ${pc.bold("npx emulate record")} ${pc.dim(service)}`,
    "",
    `  ${pc.dim("proxy")}     ${pc.bold(url)}`,
    `  ${pc.dim("upstream")}  ${upstream}`,
    `  ${pc.dim("output")}    ${output}`,
    "",
  ];
  if (hasExtractor) {
    lines.push(`  ${pc.dim("Send traffic to the proxy, then press Ctrl+C to write the seed config.")}`);
  } else {
    lines.push(`  ${pc.dim("This service has no seed extractor, so the run records traffic only.")}`);
    lines.push(`  ${pc.dim("Press Ctrl+C to stop.")}`);
  }
  lines.push("");
  console.log(lines.join("\n"));
}
