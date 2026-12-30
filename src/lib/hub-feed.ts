// The owner's Business Hub: a read-only summary of one HOA. The hub signs each request; this app only
// reads the hub's public key from HUB_URL. With HUB_URL not set, the feed is off.
import crypto from "node:crypto";
import { Pool } from "pg";

const hub = () => (process.env.HUB_URL ?? "").trim().replace(/\/$/, "");
let key: crypto.KeyObject | null = null;
let keyAt = 0;

async function loadKey() {
  if (Date.now() - keyAt < 60_000) return; // at most once a minute, even for bad signatures
  keyAt = Date.now();
  try {
    const r = await fetch(`${hub()}/.well-known/hub-key`, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000) });
    if (r.ok) key = crypto.createPublicKey({ key: Buffer.from(((await r.json()) as { key: string }).key, "base64"), format: "der", type: "spki" });
  } catch (e) {
    console.error("[hub] could not read the hub key:", e instanceof Error ? e.message : e);
  }
}

export async function feedAllowed(ts: string | null, sig: string | null) {
  if (!hub() || !ts || !sig || !/^\d{13}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > 120_000) return false;
  const good = () => {
    try {
      return !!key && crypto.verify(null, Buffer.from(`feed\nhoa-portal\n${ts}`), key, Buffer.from(sig, "base64url"));
    } catch {
      return false;
    }
  };
  if (good()) return true;
  await loadKey();
  return good();
}

const globalForHub = globalThis as unknown as { hubPool?: Pool };
const pool = () => (globalForHub.hubPool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 2 }));
const q = async <T,>(sql: string, args: unknown[]) => (await pool().query(sql, args)).rows as T[];

type Item = { id: string; level: "urgent" | "normal"; title: string; text: string; to: string; n?: number };

/** HUB_ORG picks the HOA by its short name. Without it, the feed only works when there is exactly one. */
export async function hubSummary() {
  const slug = (process.env.HUB_ORG ?? "").trim().toLowerCase();
  const orgs = await q<{ id: string; timezone: string }>(`SELECT id, timezone FROM organizations WHERE $1 = '' OR slug = $1 ORDER BY created_at LIMIT 2`, [slug]);
  if (orgs.length !== 1) return null;
  const { id, timezone } = orgs[0];
  const at = [id, timezone];
  const today = `(now() AT TIME ZONE $2)::date`;
  const [[c], arb, minutes, meetings] = await Promise.all([
    q<{ open: number; late: number; next: string | null }>(
      `SELECT count(*) FILTER (WHERE t.status NOT IN ('COMPLETED','CANCELLED'))::int AS open,
        count(*) FILTER (WHERE t.status NOT IN ('COMPLETED','CANCELLED') AND t.due_date < ${today})::int AS late,
        (SELECT to_char(min(m.meeting_date), 'Mon FMDD') FROM meetings m JOIN committees k ON k.id = m.committee_id
          WHERE k.organization_id = $1 AND m.status IN ('SCHEDULED','POSTPONED') AND m.meeting_date >= ${today}) AS next
       FROM tasks t JOIN committees c ON c.id = t.committee_id WHERE c.organization_id = $1`, at),
    q<{ id: string; ref: string; name: string; address: string }>(
      `SELECT r.id, r.reference_number AS ref, r.applicant_name AS name, r.property_address AS address FROM arb_requests r JOIN committees c ON c.id = r.committee_id
       WHERE c.organization_id = $1 AND r.status = 'SUBMITTED' ORDER BY r.created_at DESC LIMIT 15`, [id]),
    q<{ id: string; title: string; committee: string }>(
      `SELECT x.id, m.title, c.name AS committee FROM meeting_minutes x JOIN meetings m ON m.id = x.meeting_id JOIN committees c ON c.id = m.committee_id
       WHERE c.organization_id = $1 AND x.status = 'SUBMITTED' ORDER BY x.updated_at DESC LIMIT 10`, [id]),
    q<{ id: string; title: string; committee: string; start: string | null; day: string }>(
      `SELECT m.id, m.title, c.name AS committee, m.start_time AS start, CASE WHEN m.meeting_date = ${today} THEN 'today' ELSE 'tomorrow' END AS day
       FROM meetings m JOIN committees c ON c.id = m.committee_id WHERE c.organization_id = $1 AND m.status = 'SCHEDULED' AND m.meeting_date BETWEEN ${today} AND ${today} + 1 LIMIT 10`, at),
  ]);
  const clock = (t: string | null) => { const m = /^(\d\d):(\d\d)$/.exec(t ?? ""); return m ? ` at ${Number(m[1]) % 12 || 12}:${m[2]} ${Number(m[1]) < 12 ? "AM" : "PM"}` : ""; };
  const items: Item[] = [
    ...arb.map((r): Item => ({ id: `arb:${r.id}`, level: "normal", title: `New building request ${r.ref}`, text: `${r.name}, ${r.address}`, to: `/admin/arb/${r.id}` })),
    ...minutes.map((m): Item => ({ id: `minutes:${m.id}`, level: "normal", title: "Minutes are waiting for approval", text: `${m.committee}: ${m.title}`, to: `/admin/minutes/${m.id}` })),
    ...meetings.map((m): Item => ({ id: `meeting:${m.id}`, level: "normal", title: `${m.committee} meets ${m.day}${clock(m.start)}`, text: m.title, to: `/admin/meetings/${m.id}` })),
  ];
  if (c.late) items.push({ id: "tasks-late", level: "normal", title: c.late === 1 ? "1 committee task is overdue" : `${c.late} committee tasks are overdue`, text: "", to: "/admin/tasks?tab=overdue", n: c.late });
  return { stats: { deerfield: [{ label: "committee tasks", value: String(c.open) }, { label: "next committee meeting", value: c.next ?? "None set" }] }, items };
}
