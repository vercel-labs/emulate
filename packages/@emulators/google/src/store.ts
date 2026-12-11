import { Store, type Collection } from "@emulators/core";
import type {
  GoogleUser,
  GoogleGroup,
  GoogleGroupMember,
  GoogleOAuthClient,
  GoogleMessage,
  GoogleDraft,
  GoogleAttachment,
  GoogleHistoryEvent,
  GoogleLabel,
  GoogleFilter,
  GoogleForwardingAddress,
  GoogleSendAs,
  GoogleCalendar,
  GoogleCalendarEvent,
  GoogleCalendarChannel,
  GoogleDriveItem,
} from "./entities.js";

export type CalendarEventChangeType = "created" | "updated" | "deleted";

/** One committed Calendar event write, delivered to every registered listener. */
export interface CalendarEventChange {
  type: CalendarEventChangeType;
  userEmail: string;
  calendarId: string;
  event: GoogleCalendarEvent;
}

export type CalendarEventChangeListener = (change: CalendarEventChange) => void | Promise<void>;

const calendarEventListeners = new WeakMap<Store, Set<CalendarEventChangeListener>>();

/** Registers a listener for committed Calendar event writes and returns a function that removes it. */
export function observeCalendarEventChanges(store: Store, listener: CalendarEventChangeListener): () => void {
  const existing = calendarEventListeners.get(store);
  const listeners = existing ?? new Set<CalendarEventChangeListener>();
  if (!existing) calendarEventListeners.set(store, listeners);
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** Notifies every registered listener of one committed write; a failing listener never affects the write. */
export async function emitCalendarEventChange(store: Store, change: CalendarEventChange): Promise<void> {
  const listeners = [...(calendarEventListeners.get(store) ?? [])];
  await Promise.allSettled(listeners.map(async (listener) => listener(change)));
}

export interface GoogleStore {
  users: Collection<GoogleUser>;
  groups: Collection<GoogleGroup>;
  groupMembers: Collection<GoogleGroupMember>;
  oauthClients: Collection<GoogleOAuthClient>;
  messages: Collection<GoogleMessage>;
  drafts: Collection<GoogleDraft>;
  attachments: Collection<GoogleAttachment>;
  history: Collection<GoogleHistoryEvent>;
  labels: Collection<GoogleLabel>;
  filters: Collection<GoogleFilter>;
  forwardingAddresses: Collection<GoogleForwardingAddress>;
  sendAs: Collection<GoogleSendAs>;
  calendars: Collection<GoogleCalendar>;
  calendarEvents: Collection<GoogleCalendarEvent>;
  calendarChannels: Collection<GoogleCalendarChannel>;
  driveItems: Collection<GoogleDriveItem>;
}

export function getGoogleStore(store: Store): GoogleStore {
  return {
    users: store.collection<GoogleUser>("google.users", ["uid", "email"]),
    groups: store.collection<GoogleGroup>("google.groups", ["google_id", "email"]),
    groupMembers: store.collection<GoogleGroupMember>("google.group_members", [
      "group_google_id",
      "member_id",
      "email",
    ]),
    oauthClients: store.collection<GoogleOAuthClient>("google.oauth_clients", ["client_id"]),
    messages: store.collection<GoogleMessage>("google.messages", ["gmail_id", "thread_id", "user_email"]),
    drafts: store.collection<GoogleDraft>("google.drafts", ["gmail_id", "message_gmail_id", "user_email"]),
    attachments: store.collection<GoogleAttachment>("google.attachments", [
      "gmail_id",
      "message_gmail_id",
      "user_email",
    ]),
    history: store.collection<GoogleHistoryEvent>("google.history", ["gmail_id", "message_gmail_id", "user_email"]),
    labels: store.collection<GoogleLabel>("google.labels", ["gmail_id", "user_email", "name"]),
    filters: store.collection<GoogleFilter>("google.filters", ["gmail_id", "user_email"]),
    forwardingAddresses: store.collection<GoogleForwardingAddress>("google.forwarding_addresses", [
      "user_email",
      "forwarding_email",
    ]),
    sendAs: store.collection<GoogleSendAs>("google.send_as", ["user_email", "send_as_email"]),
    calendars: store.collection<GoogleCalendar>("google.calendars", ["google_id", "user_email"]),
    calendarEvents: store.collection<GoogleCalendarEvent>("google.calendar_events", [
      "google_id",
      "calendar_google_id",
      "user_email",
    ]),
    calendarChannels: store.collection<GoogleCalendarChannel>("google.calendar_channels", [
      "channel_id",
      "resource_id",
      "calendar_google_id",
      "user_email",
    ]),
    driveItems: store.collection<GoogleDriveItem>("google.drive_items", ["google_id", "user_email", "mime_type"]),
  };
}
