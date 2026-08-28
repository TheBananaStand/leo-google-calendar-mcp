#!/usr/bin/env node
//
// Google Calendar as a Leo calendar provider, over MCP.
//
// Fills the `calendar` provider role (`leo_mcp::providers`):
//
//   sync_user({user_id, access_token}) -> {calendars: [{external_calendar_id,
//                                          calendar_name?, color?, events: [...]}]}
//
// The same division as `mail` and `image_gen`: this server reads Google, and
// the hub writes `calendar_events`. It holds no database and no OAuth app — the
// hub mints an access token per call from the Google account already connected,
// so nobody re-authorizes to move this package out of the binary.
//
// Returning calendars rather than a flat event list is deliberate. The hub
// sweeps events that vanished upstream, and that sweep is scoped to one
// calendar: a pass that read two calendars and failed on the third must not
// have the third's events taken as deleted. The shape carries that scope.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const API = "https://www.googleapis.com/calendar/v3";

/** How far back and forward a pass reads. Unbounded history is mostly useless;
 *  the past window exists so a just-finished meeting doesn't vanish mid-day. */
const BACK_DAYS = 30;
const FORWARD_DAYS = 365;

// ---------------------------------------------------------------------------
// Pure mapping — everything here can be wrong without anything throwing
// ---------------------------------------------------------------------------

/**
 * Google's all-day end date is **exclusive**; Leo's is inclusive.
 *
 * A one-day event on the 9th arrives as `start 2026-03-09, end 2026-03-10`.
 * Store that verbatim and every all-day event renders one day too long — and a
 * single-day event renders across two, which is what anyone notices first.
 */
export function endDateInclusive(exclusive, start) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(exclusive ?? "");
  if (!m) return start;                      // malformed: same-day beats dropped
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** RFC3339 with an offset -> the `Z` form, so the column holds one shape. */
export function toUtc(text) {
  if (typeof text !== "string" || text === "") return undefined;
  const t = Date.parse(text);
  if (Number.isNaN(t)) return undefined;
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function nonEmpty(v) {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** `RRULE:` line out of Google's `recurrence` array, without the prefix. */
export function rruleOf(event) {
  const list = event?.recurrence;
  if (!Array.isArray(list)) return undefined;
  const line = list.find((r) => typeof r === "string" && r.startsWith("RRULE:"));
  return line ? line.slice("RRULE:".length) : undefined;
}

/**
 * One Google event -> the role's event shape, or `undefined` to skip it.
 *
 * Three kinds are skipped, each for a reason that is not obvious:
 *
 * - **cancelled** is a deletion. The hub's sweep only removes what a pass did
 *   *not* list, and a cancelled event IS listed — so leaving it in would keep a
 *   deleted event alive forever.
 * - **an instance of a series** (`recurringEventId`) arrives beside its master
 *   when one occurrence was edited. This hub stores one master carrying an
 *   RRULE and expands on read, so importing instances writes duplicate rows on
 *   top of that expansion.
 * - **no usable start/end** cannot be placed on a calendar at all.
 */
export function mapEvent(ev) {
  const id = ev?.id;
  if (typeof id !== "string" || id === "") return undefined;
  if (ev?.status === "cancelled") return undefined;
  if (typeof ev?.recurringEventId === "string") return undefined;

  const startDate = ev?.start?.date;
  const endDate = ev?.end?.date;

  let start, end, all_day;
  if (typeof startDate === "string" && typeof endDate === "string") {
    start = startDate;
    end = endDateInclusive(endDate, startDate);
    all_day = true;
  } else {
    start = toUtc(ev?.start?.dateTime);
    end = toUtc(ev?.end?.dateTime);
    if (!start || !end) return undefined;
    all_day = false;
  }

  return {
    external_id: id,
    // An untitled event is normal in Google and would render as a blank row
    // here, so it gets the same words Google shows.
    title: nonEmpty(ev?.summary) ?? "(No title)",
    start_date: start,
    end_date: end,
    all_day,
    description: nonEmpty(ev?.description),
    location: nonEmpty(ev?.location),
    rrule: rruleOf(ev),
  };
}

// ---------------------------------------------------------------------------
// Google calls
// ---------------------------------------------------------------------------

async function google(token, url) {
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (response.status === 403 || response.status === 401) {
      // Written to be read by a person: a token minted before the calendar
      // scope existed fails here, and "reconnect Google" is the fix — not
      // anything about this package.
      throw new Error(
        `Google refused the calendar request (${response.status}). If this account ` +
          `was connected before Calendar was added, reconnect Google to grant the ` +
          `calendar scope. ${detail.slice(0, 120)}`,
      );
    }
    throw new Error(`Google Calendar API ${response.status}: ${detail.slice(0, 200)}`);
  }
  return await response.json();
}

async function listCalendars(token) {
  const body = await google(token, `${API}/users/me/calendarList`);
  return (body.items ?? []).filter((c) => typeof c?.id === "string" && c.id !== "");
}

async function listEvents(token, calendarId) {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const events = [];
  let pageToken;
  do {
    const q = new URLSearchParams({
      timeMin: iso(now - BACK_DAYS * 86400000),
      timeMax: iso(now + FORWARD_DAYS * 86400000),
      maxResults: "250",
      // `false` keeps a recurring event as ONE master carrying its RRULE, which
      // is how this hub models recurrence. `true` asks Google to expand it and
      // we would store hundreds of rows the reader then expands again.
      singleEvents: "false",
    });
    if (pageToken) q.set("pageToken", pageToken);
    const body = await google(
      token,
      `${API}/calendars/${encodeURIComponent(calendarId)}/events?${q}`,
    );
    for (const ev of body.items ?? []) {
      const mapped = mapEvent(ev);
      if (mapped) events.push(mapped);
    }
    pageToken = body.nextPageToken;
  } while (pageToken);
  return events;
}

const TOOLS = {
  sync_user: {
    description: "Read one user's Google calendars and the events in them.",
    inputSchema: {
      type: "object",
      properties: { user_id: { type: "string" }, access_token: { type: "string" } },
      required: ["user_id", "access_token"],
    },
    run: async ({ access_token }) => {
      const calendars = [];
      for (const cal of await listCalendars(access_token)) {
        calendars.push({
          external_calendar_id: cal.id,
          calendar_name: nonEmpty(cal.summary),
          color: nonEmpty(cal.backgroundColor),
          events: await listEvents(access_token, cal.id),
        });
      }
      return { calendars };
    },
  },
};

export function missingRequired(name, args) {
  const required = TOOLS[name]?.inputSchema?.required ?? [];
  return required.filter((k) => {
    const v = args?.[k];
    return v === undefined || v === null || v === "";
  });
}

const server = new Server(
  { name: "leo-google-calendar-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(TOOLS).map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: t.inputSchema,
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const tool = TOOLS[name];
  if (!tool) {
    return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  }
  const missing = missingRequired(name, args);
  if (missing.length > 0) {
    return {
      isError: true,
      content: [{ type: "text", text: `${name} requires: ${missing.join(", ")}` }],
    };
  }
  try {
    return { content: [{ type: "text", text: JSON.stringify(await tool.run(args ?? {})) }] };
  } catch (error) {
    // `isError` matters more here than almost anywhere: without it a failed
    // pass reads as "this calendar is now empty", and the hub's sweep would
    // take that literally and delete the lot.
    return {
      isError: true,
      content: [{ type: "text", text: String(error?.message ?? error) }],
    };
  }
});

if (process.env.LEO_GCAL_MCP_NO_SERVE !== "1") {
  await server.connect(new StdioServerTransport());
}
