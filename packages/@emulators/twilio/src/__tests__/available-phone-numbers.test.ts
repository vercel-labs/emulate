import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ACCOUNT_SID, seedFromConfig } from "../index.js";
import { basicAuth, createTwilioTestApp, formBody, formHeaders } from "./helpers.js";

describe("Twilio available phone numbers", () => {
  let setup: ReturnType<typeof createTwilioTestApp>;

  beforeEach(() => {
    setup = createTwilioTestApp();
  });

  async function search(path: string) {
    const res = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/AvailablePhoneNumbers/${path}`,
      { headers: { Authorization: basicAuth() } },
    );
    return { status: res.status, body: (await res.json()) as any };
  }

  function phoneNumbers(body: any): string[] {
    return body.available_phone_numbers.map((number: any) => number.phone_number);
  }

  it("generates fictional local numbers in the requested area code", async () => {
    const { status, body } = await search("CA/Local.json?AreaCode=306&SmsEnabled=true&VoiceEnabled=true&PageSize=3");

    expect(status).toBe(200);
    expect(phoneNumbers(body)).toEqual(["+13065550100", "+13065550101", "+13065550102"]);
    expect(body.available_phone_numbers[0]).toEqual({
      friendly_name: "(306) 555-0100",
      phone_number: "+13065550100",
      lata: null,
      locality: null,
      rate_center: null,
      latitude: null,
      longitude: null,
      region: null,
      postal_code: null,
      iso_country: "CA",
      address_requirements: "none",
      beta: false,
      capabilities: { voice: true, SMS: true, MMS: true, fax: false },
    });
    expect(body.page).toBe(0);
    expect(body.page_size).toBe(3);
    expect(body.start).toBe(0);
    expect(body.end).toBe(3);
    expect(body.uri).toBe(`/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/AvailablePhoneNumbers/CA/Local.json`);
  });

  it("defaults generated area codes to 415 for US and 416 for CA", async () => {
    expect(phoneNumbers((await search("US/Local.json?PageSize=1")).body)).toEqual(["+14155550100"]);
    expect(phoneNumbers((await search("CA/Local.json?PageSize=1")).body)).toEqual(["+14165550100"]);
  });

  it("leaves out numbers that are already owned", async () => {
    const buy = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/IncomingPhoneNumbers.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ PhoneNumber: "+13065550100" }),
      },
    );
    expect(buy.status).toBe(201);

    const { body } = await search("CA/Local.json?AreaCode=306&PageSize=2");
    expect(phoneNumbers(body)).toEqual(["+13065550101", "+13065550102"]);
  });

  it("keeps search filters on page links", async () => {
    const first = await search("CA/Local.json?AreaCode=306&SmsEnabled=true&PageSize=2");
    expect(first.body.next_page_uri).toContain("AreaCode=306");

    const next = new URL(first.body.next_page_uri, "http://localhost");
    expect(next.searchParams.get("AreaCode")).toBe("306");
    expect(next.searchParams.get("SmsEnabled")).toBe("true");
    expect(next.searchParams.get("PageSize")).toBe("2");
    expect(next.searchParams.get("Page")).toBe("1");

    const second = await search(`CA/Local.json${next.search}`);
    expect(phoneNumbers(second.body)).toEqual(["+13065550102", "+13065550103"]);
    expect(second.body.previous_page_uri).toContain("Page=0");
  });

  it("returns seeded numbers in place of generated ones and applies filters", async () => {
    seedFromConfig(setup.store, "http://localhost:4301", {
      available_phone_numbers: [
        {
          phone_number: "+13065550142",
          friendly_name: "(306) 555-0142",
          iso_country: "ca",
          locality: "Regina",
          region: "SK",
        },
        {
          phone_number: "+13065550177",
          iso_country: "CA",
          capabilities: { sms: false, mms: false },
        },
        { phone_number: "+12045550123", iso_country: "CA", locality: "Winnipeg", region: "MB" },
        { phone_number: "+18005550100", iso_country: "CA", type: "toll_free" },
      ],
    });

    const all = await search("CA/Local.json");
    expect(phoneNumbers(all.body)).toEqual(["+13065550142", "+13065550177", "+12045550123"]);
    expect(all.body.available_phone_numbers[0]).toMatchObject({
      friendly_name: "(306) 555-0142",
      iso_country: "CA",
      locality: "Regina",
      region: "SK",
      capabilities: { voice: true, SMS: true, MMS: true, fax: false },
    });
    expect(all.body.available_phone_numbers[1].capabilities).toEqual({
      voice: true,
      SMS: false,
      MMS: false,
      fax: false,
    });

    const byAreaCode = await search("CA/Local.json?AreaCode=306");
    expect(phoneNumbers(byAreaCode.body)).toEqual(["+13065550142", "+13065550177"]);

    const smsDisabled = await search("CA/Local.json?SmsEnabled=false");
    expect(phoneNumbers(smsDisabled.body)).toEqual(["+13065550177"]);

    const anchored = await search(`CA/Local.json?Contains=${encodeURIComponent("+1204%")}`);
    expect(phoneNumbers(anchored.body)).toEqual(["+12045550123"]);

    const unseededAreaCode = await search("CA/Local.json?AreaCode=403");
    expect(phoneNumbers(unseededAreaCode.body)).toEqual([]);

    const tollFree = await search("CA/TollFree.json");
    expect(phoneNumbers(tollFree.body)).toEqual(["+18005550100"]);
    expect((await search("CA/Mobile.json")).body.available_phone_numbers).toEqual([]);
  });

  it("matches Contains letters against keypad digits", async () => {
    const { body } = await search("US/Local.json?AreaCode=415&Contains=JJJ0101$");
    expect(phoneNumbers(body)).toEqual(["+14155550101"]);

    const lowerCase = await search("US/Local.json?AreaCode=415&Contains=jjj0101$");
    expect(phoneNumbers(lowerCase.body)).toEqual(["+14155550101"]);
  });

  it("matches Contains wildcards without a regex engine", async () => {
    const repeatedRuns = await search(
      `US/Local.json?AreaCode=415&Contains=${encodeURIComponent("%1%1%1%1%")}&PageSize=100`,
    );
    expect(phoneNumbers(repeatedRuns.body)).toEqual([
      "+14155550101",
      "+14155550110",
      "+14155550111",
      "+14155550112",
      "+14155550113",
      "+14155550114",
      "+14155550115",
      "+14155550116",
      "+14155550117",
      "+14155550118",
      "+14155550119",
      "+14155550121",
      "+14155550131",
      "+14155550141",
      "+14155550151",
      "+14155550161",
      "+14155550171",
      "+14155550181",
      "+14155550191",
    ]);

    const oneDigitEach = await search(
      `US/Local.json?AreaCode=415&Contains=${encodeURIComponent("+1415555010*$")}&PageSize=100`,
    );
    expect(phoneNumbers(oneDigitEach.body)).toEqual([
      "+14155550100",
      "+14155550101",
      "+14155550102",
      "+14155550103",
      "+14155550104",
      "+14155550105",
      "+14155550106",
      "+14155550107",
      "+14155550108",
      "+14155550109",
    ]);

    const anyRun = await search(`US/Local.json?AreaCode=415&Contains=${encodeURIComponent("%555%")}&PageSize=100`);
    expect(phoneNumbers(anyRun.body)).toHaveLength(100);

    const anchoredPrefix = await search(
      `US/Local.json?AreaCode=415&Contains=${encodeURIComponent("+1416%")}&PageSize=100`,
    );
    expect(phoneNumbers(anchoredPrefix.body)).toEqual([]);
  });

  it("treats regex metacharacters in Contains literally", async () => {
    for (const contains of ["[0-9]", ".*", "+1(415", "\\d"]) {
      const { status, body } = await search(`US/Local.json?AreaCode=415&Contains=${encodeURIComponent(contains)}`);
      expect(status).toBe(200);
      expect(phoneNumbers(body)).toEqual([]);
    }
  });

  it("matches pathological Contains patterns in linear time", async () => {
    const pattern = `${"%".repeat(30)}#`;
    const started = Date.now();
    const { status, body } = await search(
      `US/Local.json?AreaCode=415&Contains=${encodeURIComponent(pattern)}&PageSize=100`,
    );
    expect(status).toBe(200);
    expect(phoneNumbers(body)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("caps the Contains pattern length", async () => {
    const allowed = await search(`US/Local.json?AreaCode=415&Contains=${encodeURIComponent("*".repeat(64))}`);
    expect(allowed.status).toBe(200);
    expect(phoneNumbers(allowed.body)).toEqual([]);

    const rejected = await search(`US/Local.json?AreaCode=415&Contains=${encodeURIComponent("*".repeat(65))}`);
    expect(rejected.status).toBe(400);
    expect(rejected.body).toMatchObject({ code: 20001, message: "Invalid Contains" });
  });

  it("generates no mobile or toll-free numbers without a seed", async () => {
    expect((await search("US/TollFree.json")).body.available_phone_numbers).toEqual([]);
    expect((await search("US/Mobile.json")).body.available_phone_numbers).toEqual([]);
  });

  it.each([
    "US/Local.json?AreaCode=999",
    "US/Local.json?AreaCode=411",
    "CA/Mobile.json?AreaCode=1",
    "US/TollFree.json?AreaCode=306",
  ])("rejects an invalid area code on %s", async (path) => {
    const { status, body } = await search(path);
    expect(status).toBe(400);
    expect(body).toMatchObject({ code: 21451, message: "Invalid area code" });
  });

  it("requires Basic auth", async () => {
    const res = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/AvailablePhoneNumbers/US/Local.json`,
    );
    expect(res.status).toBe(401);
  });
});
