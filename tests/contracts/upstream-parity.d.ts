export interface UpstreamManifest {
  name: string;
  baseUrl: string;
  version: string;
  tokenEnv: string;
  urlEnv?: string;
}

export interface ParityTarget {
  baseUrl: string;
  version: string;
  live: boolean;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface LocalParityTarget extends Omit<ParityTarget, "signal"> {
  close(): Promise<void>;
}

export type ShapeValue = string | ShapeValue[] | { [key: string]: ShapeValue };

export interface StepCapture {
  status: number;
  headers?: Record<string, string>;
  shape?: ShapeValue;
  invariant?: unknown;
  nullable?: string[];
  ignoreUpstream?: string[];
}

export interface CapturedHttpResponse {
  status: number;
  headers: Record<string, string>;
  shape: ShapeValue;
  body: unknown;
}

export interface ParityScenario {
  name: string;
  run(target: ParityTarget): Promise<Record<string, StepCapture>>;
}

export interface UpstreamParityOptions {
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void> | void, timeout?: number) => void;
  expect: (actual: unknown) => {
    toEqual(expected: unknown): void;
    toBe(expected: unknown): void;
  };
  packageJsonPath: string;
  snapshotPath?: string;
  createLocalTarget(): Promise<LocalParityTarget>;
  authHeaders(token: string): Record<string, string>;
  scenarios: ParityScenario[];
}

export function readUpstreamManifest(packageJsonPath: string): UpstreamManifest;
export function describeShape(value: unknown): ShapeValue;
export function captureResponse(res: Response, compareHeaders?: string[]): Promise<CapturedHttpResponse>;
export function diffParityCaptures(
  emulateSteps: Record<string, StepCapture>,
  upstreamSteps: Record<string, StepCapture>,
): string[];
export function upstreamParityContract(options: UpstreamParityOptions): void;
