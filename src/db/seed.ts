import { hashPassword } from "../auth/passwords.ts";
import type { Role } from "../app/policy.ts";
import type { Db } from "./index.ts";

/**
 * Sample data: three field-service companies on one SaaS, generated from a fixed seed around a given
 * "today" so the schedule always has a past, a present and a next three weeks. Names, phone numbers
 * (555-01xx) and addresses are invented.
 */

export const SAMPLE_PASSWORD = "sample-password";

interface OrgSpec {
  id: string;
  name: string;
  prefix: string;
  trade: "plumbing" | "electric" | "hvac";
  people: Array<[userId: string, role: Role]>;
}

export const PEOPLE: Record<string, { name: string; email: string }> = {
  u_maya: { name: "Maya Ortiz", email: "maya@alder.example" },
  u_sam: { name: "Sam Reyes", email: "sam@alder.example" },
  u_lee: { name: "Lee Park", email: "lee@alder.example" },
  u_priya: { name: "Priya Shah", email: "priya@alder.example" },
  u_jordan: { name: "Jordan Blake", email: "jordan@blake.example" },
  u_dana: { name: "Dana Whitfield", email: "dana@kestrel.example" },
  u_omar: { name: "Omar Haddad", email: "omar@kestrel.example" },
  u_ruth: { name: "Ruth Ellis", email: "ruth@kestrel.example" },
  u_chris: { name: "Chris Novak", email: "chris@pinestreet.example" },
  u_ana: { name: "Ana Lima", email: "ana@pinestreet.example" },
};

/** Jordan works for two of them: a technician at Alder, the dispatcher at Kestrel. */
export const ORGS: OrgSpec[] = [
  {
    id: "alder",
    name: "Alder Plumbing",
    prefix: "ALD",
    trade: "plumbing",
    people: [
      ["u_maya", "owner"],
      ["u_sam", "dispatcher"],
      ["u_lee", "technician"],
      ["u_jordan", "technician"],
      ["u_priya", "bookkeeper"],
    ],
  },
  {
    id: "kestrel",
    name: "Kestrel Electric",
    prefix: "KES",
    trade: "electric",
    people: [
      ["u_dana", "owner"],
      ["u_jordan", "dispatcher"],
      ["u_omar", "technician"],
      ["u_ruth", "technician"],
    ],
  },
  {
    id: "pine",
    name: "Pine Street Heating & Air",
    prefix: "PSH",
    trade: "hvac",
    people: [
      ["u_chris", "owner"],
      ["u_ana", "technician"],
    ],
  },
];

const WORK: Record<OrgSpec["trade"], Array<[title: string, low: number, high: number]>> = {
  plumbing: [
    ["Water heater replacement", 1400, 2600],
    ["Kitchen sink leak", 180, 420],
    ["Sewer line camera inspection", 250, 450],
    ["Toilet rebuild", 160, 340],
    ["Sump pump install", 650, 1300],
    ["Frozen pipe repair", 280, 900],
    ["Gas line pressure test", 150, 300],
    ["Backflow preventer test", 120, 220],
    ["Tankless water heater flush", 180, 260],
    ["Main shutoff valve replacement", 380, 700],
  ],
  electric: [
    ["Panel upgrade to 200A", 2400, 4200],
    ["EV charger install", 900, 1800],
    ["GFCI outlets in kitchen", 240, 520],
    ["Breaker keeps tripping", 160, 380],
    ["Generator transfer switch", 1100, 2200],
    ["Recessed lighting, living room", 700, 1500],
    ["Ceiling fan install", 180, 360],
    ["Outdoor outlet and lighting", 320, 760],
    ["Smoke detector replacement", 220, 480],
    ["Service call: flickering lights", 140, 300],
  ],
  hvac: [
    ["Furnace tune-up", 120, 220],
    ["No heat call", 180, 650],
    ["Heat pump install", 6800, 11000],
    ["Thermostat replacement", 220, 420],
    ["Duct cleaning", 380, 700],
    ["Humidifier install", 520, 950],
    ["Blower motor replacement", 600, 1100],
    ["Carbon monoxide check", 90, 160],
  ],
};

const FIRST = [
  "Helen",
  "Marcus",
  "Grace",
  "Tomas",
  "Irene",
  "Walter",
  "Nadia",
  "Felix",
  "June",
  "Arturo",
  "Bea",
  "Reggie",
  "Cora",
  "Desmond",
  "Lila",
  "Hank",
];
const LAST = [
  "Garza",
  "Lindqvist",
  "Okafor",
  "Brennan",
  "Castillo",
  "Moreau",
  "Tanaka",
  "Albright",
  "Novotny",
  "Fairchild",
  "Quinlan",
  "Sorensen",
  "Achebe",
  "Delacroix",
];
const BUSINESSES = [
  "Juniper Street Bakery",
  "Harbor View Dental",
  "Copper Kettle Diner",
  "Westbrook Apartments",
  "Maple Row Daycare",
  "Fernhill Veterinary",
  "Lantern Books",
  "Summit Self Storage",
];
const STREETS = [
  "Alder Ave",
  "Birch St",
  "Cedar Ln",
  "Dogwood Ct",
  "Elm St",
  "Fir Rd",
  "Grove Pl",
  "Hawthorn Dr",
  "Ironwood Way",
  "Juniper St",
  "Larch Ave",
  "Magnolia Blvd",
];

const NOTES = [
  "Dog in the back yard; call before opening the gate.",
  "Customer asked for the morning slot.",
  "Gate code 4417.",
  "Parts on backorder, confirm before going out.",
  "Repeat customer; quoted last spring.",
  "Park on the street, the driveway is shared.",
  "",
  "",
  "",
];

/** mulberry32: small, fast and the same on every machine. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function minDate(a: string, b: string): string {
  return a < b ? a : b;
}

function weekday(iso: string): number {
  return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

export interface SeedOptions {
  /** The date the schedule is built around, YYYY-MM-DD. */
  today: string;
  password?: string;
}

export async function seed(db: Db, opts: SeedOptions): Promise<void> {
  // One generator per organization, so changing how one is generated leaves the others as they were.
  let rand = rng(20261207);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const between = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  const hash = await hashPassword(opts.password ?? SAMPLE_PASSWORD);

  await db.transaction(async (tx) => {
    for (const [id, p] of Object.entries(PEOPLE)) {
      await tx.query("insert into users (id, email, name, password_hash) values ($1, $2, $3, $4)", [
        id,
        p.email,
        p.name,
        hash,
      ]);
    }

    for (const [index, org] of ORGS.entries()) {
      rand = rng(20261207 + index);
      await tx.query("insert into orgs (id, name, job_prefix) values ($1, $2, $3)", [
        org.id,
        org.name,
        org.prefix,
      ]);
      for (const [userId, role] of org.people) {
        await tx.query("insert into memberships (org_id, user_id, role) values ($1, $2, $3)", [
          org.id,
          userId,
          role,
        ]);
      }

      const customers: string[] = [];
      const people = new Set<string>();
      while (people.size < 16) people.add(`${pick(FIRST)} ${pick(LAST)}`);
      const names = [...people, ...BUSINESSES.filter(() => rand() < 0.75)];
      for (const name of names) {
        const { rows } = await tx.query<{ id: string }>(
          `insert into customers (org_id, name, phone, email, address) values ($1, $2, $3, $4, $5) returning id`,
          [
            org.id,
            name,
            `(${pick(["303", "406", "503", "720"])}) 555-01${String(between(0, 99)).padStart(2, "0")}`,
            `${name.toLowerCase().replace(/[^a-z]+/g, ".")}@example.com`,
            `${between(12, 980)} ${pick(STREETS)}`,
          ],
        );
        customers.push(rows[0]!.id);
      }

      const owner = org.people.find(([, r]) => r === "owner")![0];
      const office = org.people.filter(([, r]) => r === "owner" || r === "dispatcher").map(([u]) => u);
      const crew = org.people.filter(([, r]) => r === "technician").map(([u]) => u);
      let seq = 1001;
      let invoiceSeq = 5001;
      for (let offset = -56; offset <= 21; offset++) {
        const day = addDays(opts.today, offset);
        const dow = weekday(day);
        if (dow === 0) continue;
        const count = dow === 6 ? between(0, 1) : between(1 + crew.length, 2 + crew.length * 2);
        for (let k = 0; k < count; k++) {
          const [title, low, high] = pick(WORK[org.trade]);
          const past = offset < 0;
          const status =
            offset < 0
              ? rand() < 0.08
                ? "cancelled"
                : "completed"
              : offset === 0
                ? rand() < 0.5
                  ? "in_progress"
                  : "scheduled"
                : "scheduled";
          const unassigned = offset >= 1 && rand() < (offset === 1 ? 0.3 : 0.18);
          const assignedTo = unassigned ? null : pick(crew);
          const priority = rand() < 0.1 ? "urgent" : rand() < 0.2 ? "low" : "normal";
          const number = `${org.prefix}-${seq++}`;
          const { rows } = await tx.query<{ id: string }>(
            `insert into jobs (org_id, number, customer_id, title, description, status, priority, scheduled_for,
                               assigned_to, internal_notes, created_by, created_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
            [
              org.id,
              number,
              pick(customers),
              title,
              "",
              status,
              priority,
              day,
              assignedTo,
              pick(NOTES),
              rand() < 0.85 ? pick(office) : owner,
              `${addDays(day, -between(1, 12))}T15:00:00Z`,
            ],
          );
          if (!past || status !== "completed") continue;
          const issued = addDays(day, 1);
          const due = addDays(issued, rand() < 0.7 ? 30 : 15);
          const paid = due < opts.today ? rand() < 0.85 : rand() < 0.45;
          await tx.query(
            `insert into invoices (org_id, job_id, number, amount_cents, status, issued_on, due_on, paid_on)
             values ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              org.id,
              rows[0]!.id,
              `INV-${org.prefix}-${invoiceSeq++}`,
              between(low, high) * 100 + (rand() < 0.5 ? 0 : 50),
              paid ? "paid" : "sent",
              issued,
              due,
              paid ? minDate(addDays(issued, between(2, 28)), opts.today) : null,
            ],
          );
        }
      }
    }
  });
}
