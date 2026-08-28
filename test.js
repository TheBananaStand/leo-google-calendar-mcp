// Smoke test for the mapping — the only part of this server that can be wrong
// while everything still looks like it worked.
//
// A Google error is loud. A misread event is not: it lands as a real row on a
// real calendar, on the wrong days, and the first anyone knows is a birthday
// that spans two days or a series that appears a hundred times.
//
//   node test.js

process.env.LEO_GCAL_MCP_NO_SERVE = "1";

const { endDateInclusive, toUtc, rruleOf, mapEvent, missingRequired } =
  await import("./index.js");
const assert = await import("node:assert/strict");

// ── the exclusive/inclusive end date ────────────────────────────────────────
// Google: a one-day event on the 9th is start 03-09, end 03-10. Leo's end is
// inclusive. Store it verbatim and EVERY all-day event is a day too long — and
// a single-day one renders across two, which is what gets noticed.
{
  assert.equal(endDateInclusive("2026-03-10", "2026-03-09"), "2026-03-09");
  assert.equal(endDateInclusive("2026-03-12", "2026-03-09"), "2026-03-11");
  // Month and year boundaries are where naive string maths breaks.
  assert.equal(endDateInclusive("2026-04-01", "2026-03-31"), "2026-03-31");
  assert.equal(endDateInclusive("2027-01-01", "2026-12-31"), "2026-12-31");
  // Leap day.
  assert.equal(endDateInclusive("2028-03-01", "2028-02-29"), "2028-02-29");
  // Malformed: a same-day event beats a dropped one — the title and date are
  // the part someone actually needs.
  assert.equal(endDateInclusive("nonsense", "2026-03-09"), "2026-03-09");
  assert.equal(endDateInclusive(undefined, "2026-03-09"), "2026-03-09");
}

// ── timed events normalise to one shape ─────────────────────────────────────
{
  assert.equal(toUtc("2026-03-09T10:00:00-07:00"), "2026-03-09T17:00:00Z");
  assert.equal(toUtc("2026-03-09T17:00:00Z"), "2026-03-09T17:00:00Z");
  assert.equal(toUtc("not a date"), undefined);
  assert.equal(toUtc(""), undefined);
  assert.equal(toUtc(undefined), undefined);
}

// ── recurrence ──────────────────────────────────────────────────────────────
{
  assert.equal(rruleOf({ recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] }), "FREQ=WEEKLY;BYDAY=MO");
  // EXDATE lines ride in the same array and are not the rule.
  assert.equal(
    rruleOf({ recurrence: ["EXDATE;VALUE=DATE:20260316", "RRULE:FREQ=DAILY"] }),
    "FREQ=DAILY",
  );
  assert.equal(rruleOf({ recurrence: [] }), undefined);
  assert.equal(rruleOf({}), undefined);
  assert.equal(rruleOf({ recurrence: "RRULE:FREQ=DAILY" }), undefined);
}

// ── the three kinds that must be skipped ────────────────────────────────────
{
  // A cancelled event IS listed by Google, and the hub's sweep only removes
  // what a pass did NOT list — so keeping it alive here keeps a deleted event
  // on the calendar forever.
  assert.equal(mapEvent({ id: "a", status: "cancelled", start: { date: "2026-03-09" }, end: { date: "2026-03-10" } }), undefined);

  // An edited occurrence arrives beside its master. This hub stores one master
  // with an RRULE and expands on read, so importing instances writes duplicates
  // on top of that expansion.
  assert.equal(mapEvent({ id: "b", recurringEventId: "master", start: { dateTime: "2026-03-09T10:00:00Z" }, end: { dateTime: "2026-03-09T11:00:00Z" } }), undefined);

  // No usable start/end cannot be placed on a calendar at all.
  assert.equal(mapEvent({ id: "c" }), undefined);
  assert.equal(mapEvent({ id: "d", start: { dateTime: "junk" }, end: { dateTime: "junk" } }), undefined);
  // No id: it is the provider's half of the key.
  assert.equal(mapEvent({ start: { date: "2026-03-09" }, end: { date: "2026-03-10" } }), undefined);
}

// ── a whole event ───────────────────────────────────────────────────────────
{
  const e = mapEvent({
    id: "ev1",
    summary: "Dentist",
    description: "bring the form",
    location: "12 High St",
    start: { dateTime: "2026-03-09T09:30:00-07:00" },
    end: { dateTime: "2026-03-09T10:00:00-07:00" },
    recurrence: ["RRULE:FREQ=MONTHLY"],
  });
  assert.deepEqual(e, {
    external_id: "ev1",
    title: "Dentist",
    start_date: "2026-03-09T16:30:00Z",
    end_date: "2026-03-09T17:00:00Z",
    all_day: false,
    description: "bring the form",
    location: "12 High St",
    rrule: "FREQ=MONTHLY",
  });
}

{
  // All-day, untitled, nothing optional set.
  const e = mapEvent({ id: "ev2", start: { date: "2026-03-09" }, end: { date: "2026-03-10" } });
  assert.equal(e.all_day, true);
  assert.equal(e.start_date, "2026-03-09");
  assert.equal(e.end_date, "2026-03-09", "the exclusive end must come back a day");
  // Google shows "(No title)" for these; a blank row here would read as a bug.
  assert.equal(e.title, "(No title)");
  // Absent, not "" — the hub takes Option<&str> and Some("") would overwrite a
  // description the user had with an empty one.
  assert.equal(e.description, undefined);
  assert.equal(e.location, undefined);
  assert.equal(e.rrule, undefined);
}

{
  // An empty summary is the same as none.
  assert.equal(mapEvent({ id: "e", summary: "", start: { date: "2026-03-09" }, end: { date: "2026-03-10" } }).title, "(No title)");
}

// ── required params ─────────────────────────────────────────────────────────
{
  assert.deepEqual(missingRequired("sync_user", {}).sort(), ["access_token", "user_id"]);
  assert.deepEqual(missingRequired("sync_user", { user_id: "u", access_token: "t" }), []);
}

console.log("ok — exclusive end dates, recurrence and the three skips hold");
