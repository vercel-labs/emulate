import twilio from "twilio";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_SID, DEFAULT_AUTH_TOKEN, DEFAULT_PHONE_NUMBER, getTwilioStore } from "../index.js";
import { closeTwilioWebhooks, waitForTwilioWebhooks } from "../helpers.js";
import { createTwilioTestApp, formBody, formHeaders } from "./helpers.js";

const STATUS_CALLBACK = "http://app.local/twilio/status";

describe("Twilio message error codes", () => {
  let setup: ReturnType<typeof createTwilioTestApp>;

  beforeEach(() => {
    setup = createTwilioTestApp();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );
  });

  afterEach(async () => {
    await closeTwilioWebhooks(getTwilioStore(setup.store));
    vi.unstubAllGlobals();
  });

  async function post(url: string, data: Record<string, string>) {
    const response = await setup.app.request(`http://localhost${url}`, {
      method: "POST",
      headers: formHeaders(),
      body: formBody(data),
    });
    return { status: response.status, body: (await response.json()) as any };
  }

  async function createMessage() {
    const { body } = await post(`/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
      To: "+15550001111",
      From: DEFAULT_PHONE_NUMBER,
      Body: "hi",
      StatusCallback: STATUS_CALLBACK,
    });
    return body.sid as string;
  }

  function simulate(data: Record<string, string>) {
    return post("/_twilio/simulate/message-status", data);
  }

  async function fetchMessage(sid: string) {
    const response = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`,
      { headers: formHeaders() },
    );
    return (await response.json()) as any;
  }

  async function callbacks() {
    const ts = getTwilioStore(setup.store);
    await waitForTwilioWebhooks(ts);
    return ts.webhookDeliveries.all();
  }

  it.each(["failed", "undelivered"])("records ErrorCode on a message simulated as %s", async (status) => {
    const sid = await createMessage();
    const { status: httpStatus, body } = await simulate({ MessageSid: sid, Status: status, ErrorCode: "30003" });
    expect(httpStatus).toBe(200);
    expect(body.status).toBe(status);
    expect(body.error_code).toBe(30003);
    expect(body.error_message).toBe("Unreachable destination handset");

    const fetched = await fetchMessage(sid);
    expect(fetched.error_code).toBe(30003);
    expect(fetched.error_message).toBe("Unreachable destination handset");
  });

  it("sends ErrorCode in the signed status callback", async () => {
    const sid = await createMessage();
    await simulate({ MessageSid: sid, Status: "undelivered", ErrorCode: "30003" });

    const [queued, undelivered] = await callbacks();
    expect(queued.request_body).not.toHaveProperty("ErrorCode");
    expect(undelivered.event).toBe("message.undelivered");
    expect(undelivered.request_body.MessageStatus).toBe("undelivered");
    expect(undelivered.request_body.ErrorCode).toBe("30003");
    expect(
      twilio.validateRequest(
        DEFAULT_AUTH_TOKEN,
        undelivered.request_headers["X-Twilio-Signature"],
        STATUS_CALLBACK,
        undelivered.request_body,
      ),
    ).toBe(true);
  });

  it("uses ErrorMessage when given and leaves an unknown code without a message", async () => {
    const sid = await createMessage();
    const unknown = await simulate({ MessageSid: sid, Status: "failed", ErrorCode: "30034" });
    expect(unknown.body.error_code).toBe(30034);
    expect(unknown.body.error_message).toBeNull();

    const described = await simulate({
      MessageSid: sid,
      Status: "failed",
      ErrorCode: "30034",
      ErrorMessage: "Message from an unregistered number",
    });
    expect(described.body.error_message).toBe("Message from an unregistered number");
  });

  it("leaves error_code null and ErrorCode out of the callback when none is given", async () => {
    const sid = await createMessage();
    const { body } = await simulate({ MessageSid: sid, Status: "failed" });
    expect(body.error_code).toBeNull();
    expect(body.error_message).toBeNull();

    const [, failed] = await callbacks();
    expect(failed.request_body.MessageStatus).toBe("failed");
    expect(failed.request_body).not.toHaveProperty("ErrorCode");
  });

  it("keeps the error when a failed message is simulated as failed again without ErrorCode", async () => {
    const sid = await createMessage();
    await simulate({ MessageSid: sid, Status: "undelivered", ErrorCode: "30005" });
    const { body } = await simulate({ MessageSid: sid, Status: "undelivered" });
    expect(body.error_code).toBe(30005);
    expect(body.error_message).toBe("Unknown destination handset");
  });

  it("clears the error when the message moves to a status that is not a failure", async () => {
    const sid = await createMessage();
    await simulate({ MessageSid: sid, Status: "undelivered", ErrorCode: "30003" });
    const { body } = await simulate({ MessageSid: sid, Status: "delivered" });
    expect(body.error_code).toBeNull();
    expect(body.error_message).toBeNull();

    const deliveries = await callbacks();
    expect(deliveries.at(-1)?.request_body).not.toHaveProperty("ErrorCode");
  });

  it.each(["delivered", "sent", "canceled"])(
    "clears the error when the Messages API updates the message to %s",
    async (status) => {
      const sid = await createMessage();
      await simulate({ MessageSid: sid, Status: "undelivered", ErrorCode: "30003" });
      const { body } = await post(`/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`, {
        Status: status,
      });
      expect(body.status).toBe(status);
      expect(body.error_code).toBeNull();
      expect(body.error_message).toBeNull();

      const deliveries = await callbacks();
      expect(deliveries.at(-1)?.request_body.MessageStatus).toBe(status);
      expect(deliveries.at(-1)?.request_body).not.toHaveProperty("ErrorCode");
    },
  );

  it("keeps the error when the Messages API updates the body or sets a failure status", async () => {
    const sid = await createMessage();
    await simulate({ MessageSid: sid, Status: "undelivered", ErrorCode: "30003" });
    const url = `/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`;

    const redacted = await post(url, { Body: "" });
    expect(redacted.body.error_code).toBe(30003);

    const failed = await post(url, { Status: "failed" });
    expect(failed.body.error_code).toBe(30003);
    expect(failed.body.error_message).toBe("Unreachable destination handset");

    const deliveries = await callbacks();
    expect(deliveries.at(-1)?.request_body.MessageStatus).toBe("failed");
    expect(deliveries.at(-1)?.request_body.ErrorCode).toBe("30003");
  });

  it.each([
    ["an ErrorCode with a status that is not a failure", { Status: "delivered", ErrorCode: "30003" }],
    ["an ErrorMessage with a status that is not a failure", { Status: "sent", ErrorMessage: "nope" }],
    ["an ErrorCode that is not a number", { Status: "failed", ErrorCode: "handset-off" }],
  ])("rejects %s without changing the message", async (_name, data) => {
    const sid = await createMessage();
    const { status, body } = await simulate({ MessageSid: sid, ...data });
    expect(status).toBe(400);
    expect(body.code).toBe(20001);

    const fetched = await fetchMessage(sid);
    expect(fetched.status).toBe("queued");
    expect(fetched.error_code).toBeNull();
    expect(await callbacks()).toHaveLength(1);
  });

  it("shows the error code in the inspector", async () => {
    const sid = await createMessage();
    await simulate({ MessageSid: sid, Status: "undelivered", ErrorCode: "30003" });
    const html = await (await setup.app.request("http://localhost/?tab=messages")).text();
    expect(html).toContain("Error");
    expect(html).toContain("30003");
  });
});
