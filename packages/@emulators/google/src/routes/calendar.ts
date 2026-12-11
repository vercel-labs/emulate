import type { Context, RouteContext } from "@emulators/core";
import { buildCalendarDiscoveryDocument } from "../calendar-discovery.js";
import {
  awaitCalendarEventWriteTick,
  buildFreeBusyResponse,
  createCalendarEventRecord,
  deleteCalendarEventRecord,
  formatCalendarEventResource,
  formatCalendarResource,
  getCalendarById,
  getCalendarEventById,
  listCalendarsForUser,
} from "../calendar-helpers.js";
import { registerCalendarSync, syncCalendarEvents } from "../calendar-sync.js";
import type { GoogleCalendarEvent } from "../entities.js";
import { googleApiError } from "../helpers.js";
import {
  GoogleBodyError,
  getRecord,
  getRecordArray,
  parseCalendarEventInputFromBody,
  parseGoogleBody,
  requireGoogleAuth,
  requireGmailUser,
} from "../route-helpers.js";
import { emitCalendarEventChange, getGoogleStore } from "../store.js";

const clientEventIdPattern = /^[a-v0-9]{5,1024}$/;

export function calendarRoutes({ app, store, baseUrl }: RouteContext): void {
  const gs = getGoogleStore(store);
  registerCalendarSync(store);

  const readBody = async (c: Context) => {
    try {
      return await parseGoogleBody(c);
    } catch {
      return googleApiError(c, 400, "Malformed request body.", "invalidArgument", "INVALID_ARGUMENT");
    }
  };

  const parseEventInput = (c: Context, body: Record<string, unknown>) => {
    try {
      return parseCalendarEventInputFromBody(body);
    } catch (error) {
      if (error instanceof GoogleBodyError) {
        return googleApiError(c, 400, error.message, "invalidArgument", "INVALID_ARGUMENT");
      }
      throw error;
    }
  };

  const resolveEvent = (c: Context, authEmail: string): GoogleCalendarEvent | Response => {
    const event = getCalendarEventById(gs, authEmail, c.req.param("calendarId"), c.req.param("eventId"));
    if (!event) {
      return googleApiError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
    }

    return event;
  };

  const preconditionFailure = (c: Context, event: GoogleCalendarEvent): Response | undefined => {
    const ifMatch = c.req.header("If-Match")?.trim();
    if (!ifMatch || ifMatch === "*") return undefined;

    if (ifMatch !== formatCalendarEventResource(gs, event).etag) {
      return googleApiError(c, 412, "Precondition failed.", "conditionNotMet", "FAILED_PRECONDITION");
    }

    return undefined;
  };

  const writeEvent = async (c: Context, authEmail: string, event: GoogleCalendarEvent, replace: boolean) => {
    const body = await readBody(c);
    if (body instanceof Response) return body;

    const requestBody = getRecord(body, "requestBody") ?? body;
    let latest = event;
    for (;;) {
      await awaitCalendarEventWriteTick(latest);
      const current = getCalendarEventById(gs, authEmail, latest.calendar_google_id, latest.google_id);
      if (!current) {
        return googleApiError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
      }

      latest = current;
      if (Date.now() > Date.parse(latest.updated_at)) break;
    }

    const existing = replace ? undefined : formatCalendarEventResource(gs, latest);
    if (existing && "conferenceData" in requestBody && !("hangoutLink" in requestBody)) {
      delete existing.hangoutLink;
    }
    const source = existing ? { ...existing, ...requestBody } : requestBody;
    const parsed = parseEventInput(c, source);
    if (parsed instanceof Response) return parsed;

    const input = { ...parsed, google_id: latest.google_id, summary: parsed.summary ?? "" };
    if ((!input.start_date_time && !input.start_date) || (!input.end_date_time && !input.end_date)) {
      return googleApiError(c, 400, "Event start and end are required.", "invalidArgument", "INVALID_ARGUMENT");
    }

    const precondition = preconditionFailure(c, latest);
    if (precondition) return precondition;

    const updated = gs.calendarEvents.update(latest.id, input);
    if (!updated) {
      return googleApiError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
    }

    await emitCalendarEventChange(store, {
      type: "updated",
      userEmail: authEmail,
      calendarId: latest.calendar_google_id,
      event: updated,
    });

    return c.json(formatCalendarEventResource(gs, updated));
  };

  const handleEventWrite = async (c: Context, replace: boolean) => {
    const authEmail = requireGoogleAuth(c);
    if (authEmail instanceof Response) return authEmail;

    const event = resolveEvent(c, authEmail);
    if (event instanceof Response) return event;

    return writeEvent(c, authEmail, event, replace);
  };

  app.get("/discovery/v1/apis/calendar/v3/rest", (c) => {
    return c.json(buildCalendarDiscoveryDocument(baseUrl));
  });

  app.get("/calendar/v3/users/:userId/calendarList", (c) => {
    const authEmail = requireGmailUser(c);
    if (authEmail instanceof Response) return authEmail;

    return c.json({
      kind: "calendar#calendarList",
      items: listCalendarsForUser(gs, authEmail).map((calendar) => formatCalendarResource(calendar)),
    });
  });

  app.get("/calendar/v3/calendars/:calendarId/events", (c) => {
    const authEmail = requireGoogleAuth(c);
    if (authEmail instanceof Response) return authEmail;

    const calendar = getCalendarById(gs, authEmail, c.req.param("calendarId"));
    if (!calendar) {
      return googleApiError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
    }

    const url = new URL(c.req.url);
    const result = syncCalendarEvents(store, gs, authEmail, calendar.google_id, {
      syncToken: url.searchParams.get("syncToken"),
      pageToken: url.searchParams.get("pageToken"),
      showDeleted: url.searchParams.get("showDeleted"),
      maxResults: url.searchParams.get("maxResults"),
      timeMin: url.searchParams.get("timeMin"),
      timeMax: url.searchParams.get("timeMax"),
      q: url.searchParams.get("q"),
      orderBy: url.searchParams.get("orderBy"),
      iCalUID: url.searchParams.get("iCalUID"),
      updatedMin: url.searchParams.get("updatedMin"),
      privateExtendedProperty: url.searchParams.get("privateExtendedProperty"),
      sharedExtendedProperty: url.searchParams.get("sharedExtendedProperty"),
    });

    if (!result.ok) {
      if (result.status === 410) {
        return googleApiError(c, 410, result.message, result.reason, undefined, {
          domain: "calendar",
          locationType: "parameter",
          location: "syncToken",
        });
      }

      return googleApiError(c, 400, result.message, result.reason, "INVALID_ARGUMENT");
    }

    return c.json({
      kind: "calendar#events",
      updated: result.updated,
      items: result.items,
      nextPageToken: result.nextPageToken,
      nextSyncToken: result.nextSyncToken,
    });
  });

  app.post("/calendar/v3/calendars/:calendarId/events", async (c) => {
    const authEmail = requireGoogleAuth(c);
    if (authEmail instanceof Response) return authEmail;

    const calendar = getCalendarById(gs, authEmail, c.req.param("calendarId"));
    if (!calendar) {
      return googleApiError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
    }

    const body = await readBody(c);
    if (body instanceof Response) return body;

    const eventInput = parseEventInput(c, getRecord(body, "requestBody") ?? body);
    if (eventInput instanceof Response) return eventInput;

    if (eventInput.google_id !== undefined && !clientEventIdPattern.test(eventInput.google_id)) {
      return googleApiError(c, 400, "Event ID must be 5 to 1024 base32hex characters.", "invalid", "INVALID_ARGUMENT");
    }

    if (
      (!eventInput.start_date_time && !eventInput.start_date) ||
      (!eventInput.end_date_time && !eventInput.end_date)
    ) {
      return googleApiError(c, 400, "Event start and end are required.", "invalidArgument", "INVALID_ARGUMENT");
    }

    if (eventInput.google_id && getCalendarEventById(gs, authEmail, calendar.google_id, eventInput.google_id)) {
      return googleApiError(c, 409, "The requested identifier already exists.", "duplicate", "ALREADY_EXISTS");
    }

    const event = createCalendarEventRecord(gs, {
      ...eventInput,
      user_email: authEmail,
      calendar_google_id: calendar.google_id,
    });

    await emitCalendarEventChange(store, {
      type: "created",
      userEmail: authEmail,
      calendarId: calendar.google_id,
      event,
    });

    return c.json(formatCalendarEventResource(gs, event));
  });

  app.get("/calendar/v3/calendars/:calendarId/events/:eventId", (c) => {
    const authEmail = requireGoogleAuth(c);
    if (authEmail instanceof Response) return authEmail;

    const event = resolveEvent(c, authEmail);
    if (event instanceof Response) return event;

    return c.json(formatCalendarEventResource(gs, event));
  });

  app.patch("/calendar/v3/calendars/:calendarId/events/:eventId", (c) => handleEventWrite(c, false));

  app.put("/calendar/v3/calendars/:calendarId/events/:eventId", (c) => handleEventWrite(c, true));

  app.post("/calendar/v3/calendars/:calendarId/events/:eventId", (c) => {
    if (c.req.header("X-HTTP-Method-Override")?.toUpperCase() !== "PATCH") {
      return googleApiError(c, 405, "Method not allowed.", "invalidArgument", "INVALID_ARGUMENT");
    }

    return handleEventWrite(c, false);
  });

  app.delete("/calendar/v3/calendars/:calendarId/events/:eventId", async (c) => {
    const authEmail = requireGoogleAuth(c);
    if (authEmail instanceof Response) return authEmail;

    const event = resolveEvent(c, authEmail);
    if (event instanceof Response) return event;

    const precondition = preconditionFailure(c, event);
    if (precondition) return precondition;

    deleteCalendarEventRecord(gs, event);
    await emitCalendarEventChange(store, {
      type: "deleted",
      userEmail: authEmail,
      calendarId: event.calendar_google_id,
      event,
    });

    return c.body(null, 204);
  });

  app.post("/calendar/v3/freeBusy", async (c) => {
    const authEmail = requireGoogleAuth(c);
    if (authEmail instanceof Response) return authEmail;

    const body = await readBody(c);
    if (body instanceof Response) return body;

    const requestBody = getRecord(body, "requestBody") ?? body;
    const timeMin = typeof requestBody.timeMin === "string" ? requestBody.timeMin : undefined;
    const timeMax = typeof requestBody.timeMax === "string" ? requestBody.timeMax : undefined;
    const items = getRecordArray(requestBody, "items")
      .map((entry) => ({
        id: typeof entry.id === "string" ? entry.id : "",
      }))
      .filter((entry) => entry.id.length > 0);

    if (!timeMin || !timeMax) {
      return googleApiError(c, 400, "timeMin and timeMax are required.", "invalidArgument", "INVALID_ARGUMENT");
    }

    return c.json(
      buildFreeBusyResponse(gs, authEmail, {
        timeMin,
        timeMax,
        items,
      }),
    );
  });
}
