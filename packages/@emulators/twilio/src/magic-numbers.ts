import type { Context } from "@emulators/core";
import { twilioError } from "./helpers.js";

interface MagicInput {
  code: number;
  message: string;
  status?: number;
}

type MagicInputs = Record<string, MagicInput>;

// Codes and inputs follow https://www.twilio.com/docs/iam/test-credentials
export const MAGIC_VALID_NUMBER = "+15005550006";
export const MAGIC_AVAILABLE_AREA_CODE = "500";

export const MAGIC_MESSAGE_TO: MagicInputs = {
  "+15005550001": { code: 21211, message: "The 'To' number +15005550001 is not a valid phone number." },
  "+15005550002": {
    code: 21612,
    message: "The 'To' phone number: +15005550002, is not currently reachable via SMS.",
  },
  "+15005550003": {
    code: 21408,
    message:
      "Permission to send an SMS has not been enabled for the region indicated by the 'To' number: +15005550003.",
  },
  "+15005550004": { code: 21610, message: "The message From/To pair violates a blacklist rule." },
  "+15005550009": { code: 21614, message: "To number: +15005550009, is not a mobile number" },
};

export const MAGIC_MESSAGE_FROM: MagicInputs = {
  "+15005550001": {
    code: 21212,
    message: "The 'From' number +15005550001 is not a valid phone number, shortcode, or alphanumeric sender ID.",
  },
  "+15005550007": {
    code: 21606,
    message:
      "The From phone number +15005550007 is not a valid, SMS-capable inbound phone number or short code for your account.",
  },
  "+15005550008": { code: 21611, message: "SMS queue is full.", status: 429 },
};

export const MAGIC_CALL_TO: MagicInputs = {
  "+15005550001": { code: 21217, message: "The phone number you are attempting to call, +15005550001, is not valid." },
  "+15005550002": {
    code: 21214,
    message: "The phone number you are attempting to call, +15005550002, cannot be reached.",
  },
  "+15005550003": { code: 21215, message: "Account not authorized to call +15005550003." },
  "+15005550004": { code: 21216, message: "Account not allowed to call +15005550004." },
};

export const MAGIC_CALL_FROM: MagicInputs = {
  "+15005550001": { code: 21212, message: "The 'From' number +15005550001 is not a valid phone number." },
};

export const MAGIC_PURCHASE_NUMBER: MagicInputs = {
  "+15005550000": { code: 21422, message: "+15005550000 is not available." },
  "+15005550001": { code: 21421, message: "PhoneNumber is invalid" },
};

export const MAGIC_PURCHASE_AREA_CODE: MagicInputs = {
  "533": { code: 21452, message: "No phone numbers found in area code 533." },
};

export function magicInputError(
  c: Context,
  inputs: MagicInputs,
  value: string | null | undefined,
): Response | undefined {
  if (!value || !Object.hasOwn(inputs, value)) return undefined;
  const input = inputs[value];
  return twilioError(c, input.status ?? 400, input.message, input.code);
}
