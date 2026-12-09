import twilio from "twilio";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_SID,
  DEFAULT_AUTH_TOKEN,
  DEFAULT_MESSAGING_SERVICE_SID,
  DEFAULT_PHONE_NUMBER,
  DEFAULT_PHONE_NUMBER_SID,
  getTwilioStore,
  seedFromConfig,
} from "../index.js";
import { createTwilioTestApp, formBody, formHeaders, LocalTwilioRequestClient } from "./helpers.js";

const SERVICES_URL = "http://localhost/messaging/v1/Services";
const ACCOUNT_URL = `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}`;
const TWILIO_BASE_URL = "http://localhost:4301";
const ALREADY_ASSIGNED = "Phone Number is already associated with a Messaging Service";

function createService(setup: ReturnType<typeof createTwilioTestApp>, friendlyName: string) {
  return setup.app.request(SERVICES_URL, {
    method: "POST",
    headers: formHeaders(),
    body: formBody({ FriendlyName: friendlyName }),
  });
}

function updateService(
  setup: ReturnType<typeof createTwilioTestApp>,
  serviceSid: string,
  body: Record<string, string>,
) {
  return setup.app.request(`${SERVICES_URL}/${serviceSid}`, {
    method: "POST",
    headers: formHeaders(),
    body: formBody(body),
  });
}

function fetchService(setup: ReturnType<typeof createTwilioTestApp>, serviceSid: string) {
  return setup.app.request(`${SERVICES_URL}/${serviceSid}`, {
    headers: { Authorization: formHeaders().Authorization },
  });
}

function assignNumber(setup: ReturnType<typeof createTwilioTestApp>, serviceSid: string, body: Record<string, string>) {
  return setup.app.request(`${SERVICES_URL}/${serviceSid}/PhoneNumbers`, {
    method: "POST",
    headers: formHeaders(),
    body: formBody(body),
  });
}

async function buyNumber(setup: ReturnType<typeof createTwilioTestApp>, phoneNumber: string): Promise<string> {
  const res = await setup.app.request(`${ACCOUNT_URL}/IncomingPhoneNumbers.json`, {
    method: "POST",
    headers: formHeaders(),
    body: formBody({ PhoneNumber: phoneNumber }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as any).sid;
}

async function createServiceSid(setup: ReturnType<typeof createTwilioTestApp>, friendlyName: string): Promise<string> {
  const res = await createService(setup, friendlyName);
  expect(res.status).toBe(201);
  return ((await res.json()) as any).sid;
}

describe("Messaging Service fallback URLs", () => {
  let setup: ReturnType<typeof createTwilioTestApp>;

  beforeEach(() => {
    setup = createTwilioTestApp();
  });

  it("creates a service with fallbackUrl and fallbackMethod and returns them on fetch", async () => {
    const create = await setup.app.request(SERVICES_URL, {
      method: "POST",
      headers: formHeaders(),
      body: formBody({
        FriendlyName: "Fallback Service",
        FallbackUrl: "https://example.test/fallback",
        FallbackMethod: "get",
      }),
    });
    expect(create.status).toBe(201);
    const created = (await create.json()) as any;
    expect(created.fallback_url).toBe("https://example.test/fallback");
    expect(created.fallback_method).toBe("GET");

    const fetched = (await (await fetchService(setup, created.sid)).json()) as any;
    expect(fetched.fallback_url).toBe("https://example.test/fallback");
    expect(fetched.fallback_method).toBe("GET");
  });

  it("defaults fallback_url to null and fallback_method to POST", async () => {
    const fetched = (await (await fetchService(setup, DEFAULT_MESSAGING_SERVICE_SID)).json()) as any;
    expect(fetched.fallback_url).toBeNull();
    expect(fetched.fallback_method).toBe("POST");
  });

  it("updates fallbackUrl and fallbackMethod and round-trips them through fetch", async () => {
    const serviceSid = await createServiceSid(setup, "Round Trip Service");

    const update = await updateService(setup, serviceSid, {
      FallbackUrl: "https://example.test/fallback",
      FallbackMethod: "GET",
    });
    expect(update.status).toBe(200);
    const updated = (await update.json()) as any;
    expect(updated.fallback_url).toBe("https://example.test/fallback");
    expect(updated.fallback_method).toBe("GET");

    const fetched = (await (await fetchService(setup, serviceSid)).json()) as any;
    expect(fetched.fallback_url).toBe("https://example.test/fallback");
    expect(fetched.fallback_method).toBe("GET");
  });

  it("keeps fallbackUrl when other fields are updated", async () => {
    const serviceSid = await createServiceSid(setup, "Partial Update Service");
    await updateService(setup, serviceSid, {
      InboundRequestUrl: "https://example.test/inbound",
      FallbackUrl: "https://example.test/fallback",
      StatusCallback: "https://example.test/status",
    });

    const rename = await updateService(setup, serviceSid, { FriendlyName: "Renamed Service" });
    const renamed = (await rename.json()) as any;
    expect(renamed.friendly_name).toBe("Renamed Service");
    expect(renamed.inbound_request_url).toBe("https://example.test/inbound");
    expect(renamed.fallback_url).toBe("https://example.test/fallback");
    expect(renamed.status_callback).toBe("https://example.test/status");
  });

  it("does not overwrite a concurrent fallback update when the form omits fallbackUrl", async () => {
    const serviceSid = await createServiceSid(setup, "Concurrent Fallback Service");
    await updateService(setup, serviceSid, { FallbackUrl: "https://example.test/before" });

    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const slowBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        await bodyGate;
        controller.enqueue(new TextEncoder().encode(formBody({ FriendlyName: "Renamed Concurrently" })));
        controller.close();
      },
    });

    const pending = setup.app.request(`${SERVICES_URL}/${serviceSid}`, {
      method: "POST",
      headers: formHeaders(),
      body: slowBody,
      duplex: "half",
    } as RequestInit);

    const concurrent = await updateService(setup, serviceSid, { FallbackUrl: "https://example.test/after" });
    expect(concurrent.status).toBe(200);

    releaseBody();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.friendly_name).toBe("Renamed Concurrently");
    expect(body.fallback_url).toBe("https://example.test/after");
  });

  it("clears fallbackUrl when an update sends an empty value", async () => {
    const serviceSid = await createServiceSid(setup, "Cleared Fallback Service");
    await updateService(setup, serviceSid, {
      FallbackUrl: "https://example.test/fallback",
      FallbackMethod: "GET",
    });

    const cleared = (await (await updateService(setup, serviceSid, { FallbackUrl: "" })).json()) as any;
    expect(cleared.fallback_url).toBeNull();
    // Clearing the URL leaves the method, matching Twilio which only clears the field sent.
    expect(cleared.fallback_method).toBe("GET");

    const fetched = (await (await fetchService(setup, serviceSid)).json()) as any;
    expect(fetched.fallback_url).toBeNull();
  });

  it("round-trips fallbackUrl and fallbackMethod through twilio-node", async () => {
    const requestClient = new LocalTwilioRequestClient(setup.app);
    const client = twilio(DEFAULT_ACCOUNT_SID, DEFAULT_AUTH_TOKEN, { httpClient: requestClient as any });
    const service = client.messaging.v1.services(DEFAULT_MESSAGING_SERVICE_SID);

    const updated = await service.update({
      fallbackUrl: "https://example.test/fallback",
      fallbackMethod: "GET",
    });
    expect(updated.fallbackUrl).toBe("https://example.test/fallback");
    expect(updated.fallbackMethod).toBe("GET");

    const fetched = await service.fetch();
    expect(fetched.fallbackUrl).toBe("https://example.test/fallback");
    expect(fetched.fallbackMethod).toBe("GET");

    const cleared = await service.update({ fallbackUrl: "" });
    expect(cleared.fallbackUrl).toBeNull();
    expect(cleared.fallbackMethod).toBe("GET");
  });
});

describe("Messaging Service phone number uniqueness", () => {
  let setup: ReturnType<typeof createTwilioTestApp>;

  beforeEach(() => {
    setup = createTwilioTestApp();
  });

  it("attaches the seeded number to the seeded service exactly once", () => {
    const ts = getTwilioStore(setup.store);
    const assignments = ts.messagingServicePhoneNumbers.findBy("phone_number_sid", DEFAULT_PHONE_NUMBER_SID);
    expect(assignments).toHaveLength(1);
    expect(assignments[0].service_sid).toBe(DEFAULT_MESSAGING_SERVICE_SID);
  });

  it("rejects adding a number that already belongs to another service", async () => {
    const ts = getTwilioStore(setup.store);
    const otherServiceSid = await createServiceSid(setup, "Second Service");

    const res = await assignNumber(setup, otherServiceSid, { PhoneNumberSid: DEFAULT_PHONE_NUMBER_SID });
    expect(res.status).toBe(409);
    const error = (await res.json()) as any;
    expect(error.code).toBe(21710);
    expect(error.message).toBe(ALREADY_ASSIGNED);
    expect(error.more_info).toBe("https://www.twilio.com/docs/errors/21710");
    expect(error.status).toBe(409);

    expect(ts.messagingServicePhoneNumbers.findBy("phone_number_sid", DEFAULT_PHONE_NUMBER_SID)).toHaveLength(1);
    expect(ts.messagingServicePhoneNumbers.findBy("service_sid", otherServiceSid)).toHaveLength(0);
  });

  it("rejects adding the phone number by value when it is already assigned", async () => {
    const otherServiceSid = await createServiceSid(setup, "Phone Value Service");

    const res = await assignNumber(setup, otherServiceSid, { PhoneNumber: DEFAULT_PHONE_NUMBER });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe(21710);
  });

  it("rejects re-adding a number to the service that already holds it", async () => {
    const res = await assignNumber(setup, DEFAULT_MESSAGING_SERVICE_SID, {
      PhoneNumberSid: DEFAULT_PHONE_NUMBER_SID,
    });
    expect(res.status).toBe(409);
    const error = (await res.json()) as any;
    expect(error.code).toBe(21710);
    expect(error.message).toBe(ALREADY_ASSIGNED);
    expect(getTwilioStore(setup.store).messagingServicePhoneNumbers.all()).toHaveLength(1);
  });

  it("allows a number to move to another service after it is removed", async () => {
    const serviceA = await createServiceSid(setup, "Move Source Service");
    const serviceB = await createServiceSid(setup, "Move Target Service");
    const numberSid = await buyNumber(setup, "+15550009999");

    const firstAdd = await assignNumber(setup, serviceA, { PhoneNumberSid: numberSid });
    expect(firstAdd.status).toBe(201);
    const assignment = (await firstAdd.json()) as any;

    const blocked = await assignNumber(setup, serviceB, { PhoneNumberSid: numberSid });
    expect(blocked.status).toBe(409);

    const remove = await setup.app.request(`${SERVICES_URL}/${serviceA}/PhoneNumbers/${assignment.sid}`, {
      method: "DELETE",
      headers: { Authorization: formHeaders().Authorization },
    });
    expect(remove.status).toBe(204);

    const moved = await assignNumber(setup, serviceB, { PhoneNumberSid: numberSid });
    expect(moved.status).toBe(201);
    const ts = getTwilioStore(setup.store);
    const assignments = ts.messagingServicePhoneNumbers.findBy("phone_number_sid", numberSid);
    expect(assignments).toHaveLength(1);
    expect(assignments[0].service_sid).toBe(serviceB);
  });

  it("releases numbers when their service is deleted", async () => {
    const service = await createServiceSid(setup, "Deleted Service");
    const replacement = await createServiceSid(setup, "Replacement Service");
    const numberSid = await buyNumber(setup, "+15550009888");
    expect((await assignNumber(setup, service, { PhoneNumberSid: numberSid })).status).toBe(201);

    const del = await setup.app.request(`${SERVICES_URL}/${service}`, {
      method: "DELETE",
      headers: { Authorization: formHeaders().Authorization },
    });
    expect(del.status).toBe(204);

    const reassigned = await assignNumber(setup, replacement, { PhoneNumberSid: numberSid });
    expect(reassigned.status).toBe(201);
  });

  it("seeds a number under the last service that lists it without duplicating assignments", () => {
    const ts = getTwilioStore(setup.store);
    const config = {
      messaging_services: [
        { friendly_name: "Seed Service A", phone_numbers: [DEFAULT_PHONE_NUMBER] },
        { friendly_name: "Seed Service B", phone_numbers: [DEFAULT_PHONE_NUMBER] },
      ],
    };

    seedFromConfig(setup.store, TWILIO_BASE_URL, config);
    let assignments = ts.messagingServicePhoneNumbers.findBy("phone_number_sid", DEFAULT_PHONE_NUMBER_SID);
    expect(assignments).toHaveLength(1);
    const serviceB = ts.messagingServices.findOneBy("friendly_name", "Seed Service B")!;
    expect(assignments[0].service_sid).toBe(serviceB.sid);

    seedFromConfig(setup.store, TWILIO_BASE_URL, config);
    assignments = ts.messagingServicePhoneNumbers.findBy("phone_number_sid", DEFAULT_PHONE_NUMBER_SID);
    expect(assignments).toHaveLength(1);
    expect(assignments[0].service_sid).toBe(serviceB.sid);
  });

  it("keeps assignment SIDs stable when a seed lists a number under several services", () => {
    const ts = getTwilioStore(setup.store);
    const config = {
      messaging_services: [
        { friendly_name: "Stable Seed A", phone_numbers: [DEFAULT_PHONE_NUMBER] },
        { friendly_name: "Stable Seed B", phone_numbers: [DEFAULT_PHONE_NUMBER] },
      ],
    };

    seedFromConfig(setup.store, TWILIO_BASE_URL, config);
    const first = ts.messagingServicePhoneNumbers.findBy("phone_number_sid", DEFAULT_PHONE_NUMBER_SID);
    expect(first).toHaveLength(1);
    const serviceB = ts.messagingServices.findOneBy("friendly_name", "Stable Seed B")!;
    expect(first[0].service_sid).toBe(serviceB.sid);
    const assignmentSid = first[0].sid;

    seedFromConfig(setup.store, TWILIO_BASE_URL, config);
    const replayed = ts.messagingServicePhoneNumbers.findBy("phone_number_sid", DEFAULT_PHONE_NUMBER_SID);
    expect(replayed).toHaveLength(1);
    expect(replayed[0].sid).toBe(assignmentSid);
    expect(replayed[0].service_sid).toBe(serviceB.sid);

    // Reordering the seed moves ownership to the last Service that lists the number
    // without minting a new assignment SID.
    seedFromConfig(setup.store, TWILIO_BASE_URL, {
      messaging_services: [
        { friendly_name: "Stable Seed B", phone_numbers: [DEFAULT_PHONE_NUMBER] },
        { friendly_name: "Stable Seed A", phone_numbers: [DEFAULT_PHONE_NUMBER] },
      ],
    });
    const reordered = ts.messagingServicePhoneNumbers.findBy("phone_number_sid", DEFAULT_PHONE_NUMBER_SID);
    expect(reordered).toHaveLength(1);
    expect(reordered[0].sid).toBe(assignmentSid);
    const serviceA = ts.messagingServices.findOneBy("friendly_name", "Stable Seed A")!;
    expect(reordered[0].service_sid).toBe(serviceA.sid);
  });

  it("returns the conflict through twilio-node", async () => {
    const requestClient = new LocalTwilioRequestClient(setup.app);
    const client = twilio(DEFAULT_ACCOUNT_SID, DEFAULT_AUTH_TOKEN, { httpClient: requestClient as any });
    const service = await client.messaging.v1.services.create({ friendlyName: "SDK Conflict Service" });

    const phoneNumbers = client.messaging.v1.services(service.sid).phoneNumbers;
    await expect(phoneNumbers.create({ phoneNumberSid: DEFAULT_PHONE_NUMBER_SID })).rejects.toMatchObject({
      status: 409,
      code: 21710,
      message: ALREADY_ASSIGNED,
    });
  });
});
