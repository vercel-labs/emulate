import { unsupported } from "./unsupported";

export function createServer(): never {
  throw unsupported("https.createServer");
}

export function request(): never {
  throw unsupported("https.request");
}
