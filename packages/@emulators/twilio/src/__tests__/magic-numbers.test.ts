import twilio from "twilio";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ACCOUNT_SID, DEFAULT_AUTH_TOKEN, DEFAULT_PHONE_NUMBER, getTwilioStore } from "../index.js";
import { createTwilioTestApp, formBody, formHeaders, LocalTwilioRequestClient } from "./helpers.js";

interface TwilioErrorBody {
  code: number;
  message: string;
  more_info: string;
  status: number;
}

describe("Twilio magic numbers", () => {
  let setup: ReturnType<typeof createTwilioTestApp>;

  beforeEach(() => {
    setup = createTwilioTestApp();
  });

  async function post(resource: string, data: Record<string, string>) {
    const response = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/${resource}.json`,
      { method: "POST", headers: formHeaders(), body: formBody(data) },
    );
    return { status: response.status, body: (await response.json()) as any };
  }

  function expectError(result: { status: number; body: TwilioErrorBody }, code: number, status = 400) {
    expect(result.status).toBe(status);
    expect(result.body.code).toBe(code);
    expect(result.body.status).toBe(status);
    expect(result.body.more_info).toBe(`https://www.twilio.com/docs/errors/${code}`);
    expect(result.body.message).toBeTruthy();
  }

  describe("Messages", () => {
    it.each([
      ["+15005550001", 21211],
      ["+15005550002", 21612],
      ["+15005550003", 21408],
      ["+15005550004", 21610],
      ["+15005550009", 21614],
    ])("refuses To %s with error %i", async (to, code) => {
      expectError(await post("Messages", { To: to, From: DEFAULT_PHONE_NUMBER, Body: "hi" }), code);
      expect(getTwilioStore(setup.store).messages.all()).toHaveLength(0);
    });

    it.each([
      ["+15005550001", 21212, 400],
      ["+15005550007", 21606, 400],
      ["+15005550008", 21611, 429],
    ])("refuses From %s with error %i", async (from, code, status) => {
      expectError(await post("Messages", { To: "+15550001111", From: from, Body: "hi" }), code, status);
      expect(getTwilioStore(setup.store).messages.all()).toHaveLength(0);
    });

    it("accepts From +15005550006 without a seeded phone number", async () => {
      const { status, body } = await post("Messages", { To: "+15550001111", From: "+15005550006", Body: "hi" });
      expect(status).toBe(201);
      expect(body.from).toBe("+15005550006");
      expect(body.status).toBe("queued");
    });

    it("still refuses an unowned From that is not a magic number", async () => {
      expectError(await post("Messages", { To: "+15550001111", From: "+15550009999", Body: "hi" }), 21606);
    });

    it("leaves a magic To alone on the WhatsApp channel", async () => {
      const store = getTwilioStore(setup.store);
      store.phoneNumbers.insert({
        ...store.phoneNumbers.findOneBy("phone_number", DEFAULT_PHONE_NUMBER)!,
        sid: "PN11111111111111111111111111111111",
        phone_number: `whatsapp:${DEFAULT_PHONE_NUMBER}`,
      });
      const { status } = await post("Messages", {
        To: "whatsapp:+15005550001",
        From: `whatsapp:${DEFAULT_PHONE_NUMBER}`,
        Body: "hi",
      });
      expect(status).toBe(201);
    });

    it("surfaces the magic error code through twilio-node", async () => {
      const client = twilio(DEFAULT_ACCOUNT_SID, DEFAULT_AUTH_TOKEN, {
        httpClient: new LocalTwilioRequestClient(setup.app) as any,
      });
      await expect(
        client.messages.create({ to: "+15005550001", from: DEFAULT_PHONE_NUMBER, body: "hi" }),
      ).rejects.toMatchObject({ code: 21211, status: 400 });
    });
  });

  describe("Calls", () => {
    it.each([
      ["+15005550001", 21217],
      ["+15005550002", 21214],
      ["+15005550003", 21215],
      ["+15005550004", 21216],
    ])("refuses To %s with error %i", async (to, code) => {
      expectError(await post("Calls", { To: to, From: DEFAULT_PHONE_NUMBER, Twiml: "<Response/>" }), code);
      expect(getTwilioStore(setup.store).calls.all()).toHaveLength(0);
    });

    it("refuses From +15005550001 with error 21212", async () => {
      expectError(await post("Calls", { To: "+15550003333", From: "+15005550001", Twiml: "<Response/>" }), 21212);
    });

    it("accepts From +15005550006 without a seeded phone number", async () => {
      const { status, body } = await post("Calls", {
        To: "+15550003333",
        From: "+15005550006",
        Twiml: "<Response/>",
      });
      expect(status).toBe(201);
      expect(body.from).toBe("+15005550006");
      expect(body.phone_number_sid).toBeNull();
    });

    it("still refuses an unowned From that is not a magic number", async () => {
      expectError(await post("Calls", { To: "+15550003333", From: "+15550009999", Twiml: "<Response/>" }), 21210);
    });
  });

  describe("IncomingPhoneNumbers", () => {
    it.each([
      ["+15005550000", 21422],
      ["+15005550001", 21421],
    ])("refuses PhoneNumber %s with error %i", async (phoneNumber, code) => {
      expectError(await post("IncomingPhoneNumbers", { PhoneNumber: phoneNumber }), code);
    });

    it("buys PhoneNumber +15005550006", async () => {
      const { status, body } = await post("IncomingPhoneNumbers", { PhoneNumber: "+15005550006" });
      expect(status).toBe(201);
      expect(body.phone_number).toBe("+15005550006");
    });

    it("refuses AreaCode 533 with error 21452", async () => {
      expectError(await post("IncomingPhoneNumbers", { AreaCode: "533" }), 21452);
    });

    it("buys +15005550006 for AreaCode 500", async () => {
      const { status, body } = await post("IncomingPhoneNumbers", { AreaCode: "500" });
      expect(status).toBe(201);
      expect(body.phone_number).toBe("+15005550006");
    });

    it("prefers PhoneNumber over a magic AreaCode", async () => {
      const { status, body } = await post("IncomingPhoneNumbers", { PhoneNumber: "+15550007777", AreaCode: "533" });
      expect(status).toBe(201);
      expect(body.phone_number).toBe("+15550007777");
    });

    it("ignores an AreaCode that names an inherited object key", async () => {
      expectError(await post("IncomingPhoneNumbers", { AreaCode: "constructor" }), 21421);
    });
  });
});
