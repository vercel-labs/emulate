/** A refusal a board answers as its API's error body: its status, code, and message. */
export class ApiFault extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message = code) {
    super(message);
    this.name = "ApiFault";
    this.status = status;
    this.code = code;
  }
}
