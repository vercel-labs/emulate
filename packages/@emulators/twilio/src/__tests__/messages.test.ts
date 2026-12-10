import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ACCOUNT_SID, DEFAULT_MESSAGING_SERVICE_SID, DEFAULT_PHONE_NUMBER } from "../index.js";
import { createTwilioTestApp, formBody, formHeaders } from "./helpers.js";

interface CreatedMessage {
  status: string;
  messaging_service_sid: string | null;
}

describe("Twilio message creation", () => {
  let setup: ReturnType<typeof createTwilioTestApp>;

  beforeEach(() => {
    setup = createTwilioTestApp();
  });

  async function createMessage(data: Record<string, string>) {
    const response = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody(data),
      },
    );
    return { status: response.status, message: (await response.json()) as CreatedMessage };
  }

  it("answers accepted for a Messaging Service send without From", async () => {
    const { status, message } = await createMessage({
      To: "+15005550006",
      MessagingServiceSid: DEFAULT_MESSAGING_SERVICE_SID,
      Body: "hi",
    });
    expect(status).toBe(201);
    expect(message.status).toBe("accepted");
    expect(message.messaging_service_sid).toBe(DEFAULT_MESSAGING_SERVICE_SID);
  });

  it("answers queued for a send with an explicit From", async () => {
    const { status, message } = await createMessage({ To: "+15005550006", From: DEFAULT_PHONE_NUMBER, Body: "hi" });
    expect(status).toBe(201);
    expect(message.status).toBe("queued");
  });

  it("answers queued for a Messaging Service send that also passes From", async () => {
    const { status, message } = await createMessage({
      To: "+15005550006",
      MessagingServiceSid: DEFAULT_MESSAGING_SERVICE_SID,
      From: DEFAULT_PHONE_NUMBER,
      Body: "hi",
    });
    expect(status).toBe(201);
    expect(message.status).toBe("queued");
    expect(message.messaging_service_sid).toBe(DEFAULT_MESSAGING_SERVICE_SID);
  });

  it("answers scheduled for a scheduled Messaging Service send", async () => {
    const { status, message } = await createMessage({
      To: "+15005550006",
      MessagingServiceSid: DEFAULT_MESSAGING_SERVICE_SID,
      Body: "later",
      ScheduleType: "fixed",
      SendAt: new Date(Date.now() + 10 * 60 * 1000).toUTCString(),
    });
    expect(status).toBe(201);
    expect(message.status).toBe("scheduled");
  });
});
