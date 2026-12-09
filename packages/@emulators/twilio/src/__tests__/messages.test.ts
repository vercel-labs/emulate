import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_SID, DEFAULT_MESSAGING_SERVICE_SID, DEFAULT_PHONE_NUMBER } from "../index.js";
import { createTwilioTestApp, formBody, formHeaders } from "./helpers.js";

describe("Twilio message creation status", () => {
  let setup: ReturnType<typeof createTwilioTestApp>;

  beforeEach(() => {
    setup = createTwilioTestApp();
    vi.restoreAllMocks();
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
    return { response, json: (await response.json()) as any };
  }

  it("answers accepted for a Messaging Service send without From", async () => {
    const { response, json } = await createMessage({
      To: "+15005550006",
      MessagingServiceSid: DEFAULT_MESSAGING_SERVICE_SID,
      Body: "hi",
    });
    expect(response.status).toBe(201);
    expect(json.status).toBe("accepted");
  });

  it("answers queued for a send with an explicit From", async () => {
    const { response, json } = await createMessage({
      To: "+15005550006",
      From: DEFAULT_PHONE_NUMBER,
      Body: "hi",
    });
    expect(response.status).toBe(201);
    expect(json.status).toBe("queued");
  });

  it("answers queued for a Messaging Service send that also passes From", async () => {
    const { response, json } = await createMessage({
      To: "+15005550006",
      MessagingServiceSid: DEFAULT_MESSAGING_SERVICE_SID,
      From: DEFAULT_PHONE_NUMBER,
      Body: "hi",
    });
    expect(response.status).toBe(201);
    expect(json.status).toBe("queued");
  });

  it("still answers scheduled when ScheduleType is set on a Messaging Service send", async () => {
    const { response, json } = await createMessage({
      To: "+15005550006",
      MessagingServiceSid: DEFAULT_MESSAGING_SERVICE_SID,
      Body: "hi",
      ScheduleType: "fixed",
    });
    expect(response.status).toBe(201);
    expect(json.status).toBe("scheduled");
  });
});
