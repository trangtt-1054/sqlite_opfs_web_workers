import type { CaseBriefing, DbLike, SqlValue } from "../db/types.ts";
import { Rng } from "./rng.ts";
import { obfuscate } from "./obfuscate.ts";
import { FTS_SQL, SCHEMA_SQL } from "./schema.ts";
import * as bank from "./banks.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** UTC everywhere: the same seed must produce the same city in every timezone. */
function stamp(ms: number): string {
  const d = new Date(ms);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}
const dayStamp = (ms: number) => stamp(ms).slice(0, 10);

export interface GenerateOptions {
  seed: number;
  /** Scales the volume of background events. 1 ≈ 300k rows. */
  scale?: number;
  onProgress?: (fraction: number, label: string) => void;
}

export interface IntegrityCheck {
  label: string;
  sql: string;
  found: number;
  expected: number;
  repaired: number;
}

export interface GeneratedCase {
  briefing: CaseBriefing;
  rowCount: number;
  checks: IntegrityCheck[];
  ftsAvailable: boolean;
}

interface Person {
  id: number;
  name: string;
  first: string;
  phone: string;
  addressId: number;
  districtId: number;
}

/** Insert many rows through one prepared statement, inside the caller's transaction. */
function bulkInsert(
  db: DbLike,
  sql: string,
  rows: SqlValue[][],
  onChunk?: (done: number, total: number) => void,
): number {
  const stmt = db.prepare(sql);
  try {
    for (let i = 0; i < rows.length; i++) {
      stmt.run(rows[i]);
      if (onChunk && i > 0 && i % 15_000 === 0) onChunk(i, rows.length);
    }
  } finally {
    stmt.finalize();
  }
  return rows.length;
}

export function generateCase(db: DbLike, opts: GenerateOptions): GeneratedCase {
  const rng = new Rng(opts.seed);
  const scale = opts.scale ?? 1;
  const report = opts.onProgress ?? (() => {});
  let rowCount = 0;

  report(0.02, "Clearing the evidence room");
  db.exec(SCHEMA_SQL);
  db.exec("BEGIN");

  // ---------------------------------------------------------------- geography
  report(0.06, "Surveying Halvard");
  const districts = bank.DISTRICTS.map((name, i) => ({
    id: i + 1,
    name,
    // Each exchange has its own three-digit prefix, so a phone number tells you
    // which part of town it rings in — if you think to look.
    exchange: String(700 + i * 13),
  }));
  rowCount += bulkInsert(
    db,
    "INSERT INTO districts (id, name) VALUES (?, ?)",
    districts.map((d) => [d.id, d.name]),
  );

  const streetNames = new Set<string>();
  const streets: { id: number; districtId: number; name: string }[] = [];
  for (const first of bank.STREET_FIRST) {
    for (const kind of rng.sample(bank.STREET_KIND, 3)) {
      const name = `${first} ${kind}`;
      if (streetNames.has(name)) continue;
      streetNames.add(name);
      streets.push({
        id: streets.length + 1,
        // Round-robin: every district must own several streets, or picking a
        // street "in the crime district" could fail.
        districtId: districts[streets.length % districts.length].id,
        name,
      });
    }
  }
  rowCount += bulkInsert(
    db,
    "INSERT INTO streets (id, district_id, name) VALUES (?, ?, ?)",
    streets.map((s) => [s.id, s.districtId, s.name]),
  );

  const addresses: { id: number; streetId: number; number: number; districtId: number }[] = [];
  for (const street of streets) {
    const houses = rng.int(12, 40);
    for (let n = 1; n <= houses; n++) {
      addresses.push({
        id: addresses.length + 1,
        streetId: street.id,
        number: n,
        districtId: street.districtId,
      });
    }
  }
  rowCount += bulkInsert(
    db,
    "INSERT INTO addresses (id, street_id, number) VALUES (?, ?, ?)",
    addresses.map((a) => [a.id, a.streetId, a.number]),
  );

  // ------------------------------------------------------------------- people
  report(0.14, "Taking the census");
  const people: Person[] = [];
  const usedNames = new Set<string>();
  const usedPhones = new Set<string>();
  const occupancy = new Map<number, number>();
  const target = Math.round(1800 * scale);

  for (let i = 0; i < target; i++) {
    let first = rng.pick(bank.FIRST_NAMES);
    let name = `${first} ${rng.pick(bank.LAST_NAMES)}`;
    for (let attempt = 0; attempt < 8 && usedNames.has(name); attempt++) {
      first = rng.pick(bank.FIRST_NAMES);
      name = `${first} ${rng.pick(bank.LAST_NAMES)}`;
    }
    if (usedNames.has(name)) continue;
    usedNames.add(name);

    const address = rng.pick(addresses);
    occupancy.set(address.id, (occupancy.get(address.id) ?? 0) + 1);

    const exchange = districts[address.districtId - 1].exchange;
    let phone = `${exchange}-${pad(rng.int(1000, 9999), 4)}`;
    while (usedPhones.has(phone)) phone = `${exchange}-${pad(rng.int(1000, 9999), 4)}`;
    usedPhones.add(phone);

    people.push({
      id: people.length + 1,
      name,
      first,
      phone,
      addressId: address.id,
      districtId: address.districtId,
    });
    rowCount++;
  }

  bulkInsert(
    db,
    `INSERT INTO people
       (id, name, birth_year, occupation, address_id, phone, height_cm, build, hair, quirk)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    people.map((p) => [
      p.id,
      p.name,
      1928 - rng.int(19, 74),
      rng.pick(bank.OCCUPATIONS),
      p.addressId,
      p.phone,
      rng.int(152, 196),
      rng.pick(bank.BUILDS),
      rng.pick(bank.HAIR),
      rng.chance(0.35) ? rng.pick(bank.QUIRKS) : null,
    ]),
  );

  // --------------------------------------------------- clubs, cars, cards, etc
  report(0.22, "Filing club rosters and vehicle registrations");
  rowCount += bulkInsert(
    db,
    "INSERT INTO orgs (id, name, kind) VALUES (?, ?, ?)",
    bank.ORGS.map((o, i) => [i + 1, o.name, o.kind]),
  );
  const gymIds = bank.ORGS.map((o, i) => ({ ...o, id: i + 1 }))
    .filter((o) => o.kind === "gymnasium")
    .map((o) => o.id);

  const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const memberNo = () =>
    `${pad(rng.int(10, 99))}${rng.pick(LETTERS.split(""))}-${pad(rng.int(1000, 9999), 4)}`;
  const plate = () =>
    `${rng.pick(LETTERS.split(""))}${rng.pick(LETTERS.split(""))}` +
    `${pad(rng.int(100, 999), 3)}${rng.pick(LETTERS.split(""))}`;

  const memberships: { id: number; orgId: number; personId: number; no: string }[] = [];
  for (const person of people) {
    const clubs = rng.chance(0.55) ? rng.int(1, 2) : 0;
    for (const org of rng.sample(bank.ORGS.map((_, i) => i + 1), clubs)) {
      memberships.push({
        id: memberships.length + 1,
        orgId: org,
        personId: person.id,
        no: memberNo(),
      });
    }
  }

  const vehicles: { id: number; ownerId: number; colour: string; plate: string }[] = [];
  for (const person of people) {
    if (!rng.chance(0.42)) continue;
    vehicles.push({
      id: vehicles.length + 1,
      ownerId: person.id,
      colour: rng.pick(bank.CAR_COLOURS),
      plate: plate(),
    });
  }

  const stations = districts.flatMap((d, i) =>
    [`${d.name} Halt`, `${d.name} Junction`, i % 2 === 0 ? `${d.name} Sidings` : null]
      .filter((n): n is string => n !== null)
      .map((name) => ({ id: 0, name, districtId: d.id })),
  );
  stations.forEach((s, i) => (s.id = i + 1));
  rowCount += bulkInsert(
    db,
    "INSERT INTO stations (id, name, district_id) VALUES (?, ?, ?)",
    stations.map((s) => [s.id, s.name, s.districtId]),
  );

  const cards = people
    .filter(() => rng.chance(0.8))
    .map((p, i) => ({ id: i + 1, personId: p.id, serial: `HTC${pad(400000 + i, 6)}` }));
  rowCount += bulkInsert(
    db,
    "INSERT INTO transit_cards (id, person_id, serial) VALUES (?, ?, ?)",
    cards.map((c) => [c.id, c.personId, c.serial]),
  );
  const cardByPerson = new Map(cards.map((c) => [c.personId, c.id]));

  const cameras = districts.flatMap((d) =>
    Array.from({ length: 5 }, (_, k) => ({
      id: 0,
      label: `${d.name} cam ${k + 1}`,
      districtId: d.id,
    })),
  );
  cameras.forEach((c, i) => (c.id = i + 1));
  rowCount += bulkInsert(
    db,
    "INSERT INTO cameras (id, label, district_id) VALUES (?, ?, ?)",
    cameras.map((c) => [c.id, c.label, c.districtId]),
  );

  const shops = bank.SHOPS.map((name, i) => ({
    id: i + 1,
    name,
    districtId: rng.pick(districts).id,
  }));
  rowCount += bulkInsert(
    db,
    "INSERT INTO shops (id, name, district_id) VALUES (?, ?, ?)",
    shops.map((s) => [s.id, s.name, s.districtId]),
  );

  // ------------------------------------------------------------------ the case
  report(0.30, "Committing a murder");
  const crimeDistrict = rng.pick(districts);
  const crimeStreet = rng.pick(streets.filter((s) => s.districtId === crimeDistrict.id));
  const venue = `${rng.int(2, 40)} ${crimeStreet.name}`;
  const venueKind = rng.pick([
    "the pawnbroker's back room", "the printworks", "a bonded warehouse",
    "the Corvid Theatre stage door", "a billiard hall", "the ferry office",
    "a cold store", "the Temperance Hall",
  ]);
  const crimeAt =
    Date.UTC(1928, rng.int(0, 11), rng.int(4, 26), 22, rng.int(40, 49), rng.int(0, 59));
  const windowStart = crimeAt - 55 * DAY;

  // Cast the three principals from different districts so the geography reads
  // like a real crime: hired muscle from out of the area, money from uptown.
  const victim = rng.pick(people.filter((p) => p.districtId === crimeDistrict.id));
  const culprit = rng.pick(
    people.filter((p) => p.id !== victim.id && p.districtId !== crimeDistrict.id),
  );
  const mastermind = rng.pick(
    people.filter(
      (p) => p.id !== victim.id && p.id !== culprit.id && p.districtId !== culprit.districtId,
    ),
  );

  // --- plant the two half-facts the witnesses will half-remember -------------
  const gymId = rng.pick(gymIds);
  const gymName = bank.ORGS[gymId - 1].name;
  const culpritMemberNo = memberNo();
  const memberPrefix = culpritMemberNo.slice(0, 3);
  const culpritPlate = plate();
  const plateFragment = culpritPlate.slice(1, 4);
  const culpritColour = rng.pick(bank.CAR_COLOURS);
  const culpritMake = rng.pick(bank.CAR_MAKES);
  const culpritModel = rng.pick(bank.CAR_MODELS);

  memberships.push({
    id: memberships.length + 1,
    orgId: gymId,
    personId: culprit.id,
    no: culpritMemberNo,
  });
  vehicles.push({
    id: vehicles.length + 1,
    ownerId: culprit.id,
    colour: culpritColour,
    plate: culpritPlate,
  });

  // Decoys: enough that neither half-fact alone narrows it down.
  const otherGymMembers = rng.sample(
    people.filter((p) => p.id !== culprit.id),
    7,
  );
  for (const p of otherGymMembers) {
    memberships.push({
      id: memberships.length + 1,
      orgId: gymId,
      personId: p.id,
      no: `${memberPrefix}-${pad(rng.int(1000, 9999), 4)}`,
    });
  }
  const otherPlateOwners = rng.sample(
    people.filter((p) => p.id !== culprit.id && !otherGymMembers.some((o) => o.id === p.id)),
    6,
  );
  for (const p of otherPlateOwners) {
    vehicles.push({
      id: vehicles.length + 1,
      ownerId: p.id,
      colour: culpritColour,
      plate:
        rng.pick(LETTERS.split("")) + plateFragment + pad(rng.int(0, 9)) +
        rng.pick(LETTERS.split("")),
    });
  }

  rowCount += bulkInsert(
    db,
    `INSERT INTO memberships (id, org_id, person_id, member_no, joined_on, visits_ytd)
     VALUES (?, ?, ?, ?, ?, ?)`,
    memberships.map((m) => [
      m.id,
      m.orgId,
      m.personId,
      m.no,
      dayStamp(crimeAt - rng.int(30, 2200) * DAY),
      rng.weightedInt(0, 180),
    ]),
  );
  rowCount += bulkInsert(
    db,
    "INSERT INTO vehicles (id, owner_id, make, model, colour, plate) VALUES (?, ?, ?, ?, ?, ?)",
    vehicles.map((v) => [
      v.id,
      v.ownerId,
      v.ownerId === culprit.id ? culpritMake : rng.pick(bank.CAR_MAKES),
      v.ownerId === culprit.id ? culpritModel : rng.pick(bank.CAR_MODELS),
      v.colour,
      v.plate,
    ]),
  );

  // ---------------------------------------------------------- background noise
  report(0.42, "Reading 90,000 tram taps");
  const tapRows: SqlValue[][] = [];
  const tapCount = Math.round(90_000 * scale);
  for (let i = 0; i < tapCount; i++) {
    const card = rng.pick(cards);
    const day = windowStart + rng.int(0, 56) * DAY;
    const hour = rng.chance(0.55) ? rng.pick([7, 8, 9, 17, 18, 19]) : rng.int(5, 23);
    tapRows.push([
      i + 1,
      card.id,
      rng.pick(stations).id,
      stamp(day + hour * HOUR + rng.int(0, 59) * MINUTE + rng.int(0, 59) * 1000),
      rng.chance(0.5) ? "in" : "out",
    ]);
  }
  rowCount += bulkInsert(
    db,
    "INSERT INTO transit_taps (id, card_id, station_id, tapped_at, direction) VALUES (?, ?, ?, ?, ?)",
    tapRows,
    (done, total) => report(0.42 + 0.14 * (done / total), `Reading tram taps (${done.toLocaleString()})`),
  );

  report(0.56, "Developing 120,000 frames of CCTV");
  const sightingRows: SqlValue[][] = [];
  const sightingCount = Math.round(120_000 * scale);
  for (let i = 0; i < sightingCount; i++) {
    const identified = rng.chance(0.82);
    sightingRows.push([
      i + 1,
      rng.pick(cameras).id,
      identified ? rng.pick(people).id : null,
      stamp(windowStart + rng.int(0, 56) * DAY + rng.int(5, 23) * HOUR + rng.int(0, 59) * MINUTE),
      Number((0.4 + rng.next() * 0.6).toFixed(2)),
    ]);
  }
  rowCount += bulkInsert(
    db,
    "INSERT INTO cctv_sightings (id, camera_id, person_id, seen_at, confidence) VALUES (?, ?, ?, ?, ?)",
    sightingRows,
    (done, total) => report(0.56 + 0.12 * (done / total), `Developing CCTV frames (${done.toLocaleString()})`),
  );

  report(0.68, "Transcribing the telephone exchange");
  const phones = people.map((p) => p.phone);
  const callRows: SqlValue[][] = [];
  const callCount = Math.round(45_000 * scale);
  for (let i = 0; i < callCount; i++) {
    const a = rng.pick(phones);
    let b = rng.pick(phones);
    while (b === a) b = rng.pick(phones);
    callRows.push([
      i + 1,
      a,
      b,
      stamp(windowStart + rng.int(0, 56) * DAY + rng.int(7, 22) * HOUR + rng.int(0, 59) * MINUTE),
      rng.weightedInt(8, 900),
    ]);
  }
  // The call that hired him: late, short, and from the wrong end of town.
  const hireCallAt = crimeAt - rng.int(100, 130) * MINUTE;
  callRows.push([
    callRows.length + 1,
    mastermind.phone,
    culprit.phone,
    stamp(hireCallAt),
    rng.int(40, 95),
  ]);
  // Decoy calls in the same window so the time filter alone is not enough.
  for (let i = 0; i < 4; i++) {
    callRows.push([
      callRows.length + 1,
      rng.pick(phones),
      culprit.phone,
      stamp(crimeAt - rng.int(95, 140) * MINUTE),
      rng.int(20, 200),
    ]);
  }
  rowCount += bulkInsert(
    db,
    "INSERT INTO phone_calls (id, caller_phone, callee_phone, started_at, duration_s) VALUES (?, ?, ?, ?, ?)",
    callRows,
    (done, total) => report(0.68 + 0.08 * (done / total), `Transcribing calls (${done.toLocaleString()})`),
  );

  report(0.78, "Totting up the shop ledgers");
  const purchaseRows: SqlValue[][] = [];
  const purchaseCount = Math.round(40_000 * scale);
  for (let i = 0; i < purchaseCount; i++) {
    purchaseRows.push([
      i + 1,
      rng.pick(shops).id,
      rng.pick(people).id,
      rng.pick(bank.GOODS),
      rng.int(2, 480),
      stamp(windowStart + rng.int(0, 56) * DAY + rng.int(8, 21) * HOUR + rng.int(0, 59) * MINUTE),
    ]);
  }
  // Somebody bought the tools of the trade three days out.
  purchaseRows.push([
    purchaseRows.length + 1,
    rng.pick(shops).id,
    culprit.id,
    rng.pick(bank.NOTABLE_GOODS),
    rng.int(600, 2400),
    stamp(crimeAt - 3 * DAY + 11 * HOUR),
  ]);
  rowCount += bulkInsert(
    db,
    "INSERT INTO purchases (id, shop_id, person_id, item, price_pence, bought_at) VALUES (?, ?, ?, ?, ?, ?)",
    purchaseRows,
  );

  const transferRows: SqlValue[][] = [];
  const transferCount = Math.round(12_000 * scale);
  for (let i = 0; i < transferCount; i++) {
    const from = rng.pick(people);
    let to = rng.pick(people);
    while (to.id === from.id) to = rng.pick(people);
    transferRows.push([
      i + 1,
      from.id,
      to.id,
      rng.weightedInt(200, 40_000),
      dayStamp(windowStart + rng.int(0, 56) * DAY),
      rng.pick(bank.TRANSFER_MEMOS),
    ]);
  }
  // Half up front, half after. Both from the same account.
  transferRows.push([
    transferRows.length + 1,
    mastermind.id,
    culprit.id,
    rng.int(60_000, 90_000),
    dayStamp(crimeAt - 6 * DAY),
    "consultancy",
  ]);
  transferRows.push([
    transferRows.length + 1,
    mastermind.id,
    culprit.id,
    rng.int(60_000, 90_000),
    dayStamp(crimeAt + 1 * DAY),
    "consultancy",
  ]);
  rowCount += bulkInsert(
    db,
    "INSERT INTO bank_transfers (id, from_person, to_person, amount_pence, sent_at, memo) VALUES (?, ?, ?, ?, ?, ?)",
    transferRows,
  );

  // ------------------------------------------- corroborating trail (optional)
  const crimeStation = rng.pick(stations.filter((s) => s.districtId === crimeDistrict.id));
  const culpritCard = cardByPerson.get(culprit.id);
  if (culpritCard) {
    db.run(
      "INSERT INTO transit_taps (card_id, station_id, tapped_at, direction) VALUES (?, ?, ?, ?)",
      [culpritCard, crimeStation.id, stamp(crimeAt + 9 * MINUTE), "in"],
    );
    rowCount++;
  }
  const crimeCamera = rng.pick(cameras.filter((c) => c.districtId === crimeDistrict.id));
  db.run(
    "INSERT INTO cctv_sightings (camera_id, person_id, seen_at, confidence) VALUES (?, ?, ?, ?)",
    [crimeCamera.id, culprit.id, stamp(crimeAt + 4 * MINUTE), 0.91],
  );
  rowCount++;

  // ---------------------------------------------------------------- witnesses
  report(0.86, "Typing up witness statements");
  const witnessStreet = rng.pick(streets.filter((s) => s.districtId === crimeDistrict.id));
  const streetAddresses = addresses
    .filter((a) => a.streetId === witnessStreet.id)
    .sort((a, b) => b.number - a.number);
  const topAddress = streetAddresses[0];
  // The first witness must be the sole resident of the highest-numbered house,
  // otherwise the report's description is ambiguous.
  const evicted = people.filter(
    (p) => p.addressId === topAddress.id && p.id !== culprit.id && p.id !== victim.id,
  );
  const witness1 = evicted[0] ?? people.find((p) => p.id !== culprit.id && p.id !== victim.id)!;
  for (const p of evicted.slice(1)) {
    const spare = rng.pick(addresses.filter((a) => a.streetId !== witnessStreet.id));
    db.run("UPDATE people SET address_id = ? WHERE id = ?", [spare.id, p.id]);
    p.addressId = spare.id;
  }
  if (witness1.addressId !== topAddress.id) {
    db.run("UPDATE people SET address_id = ? WHERE id = ?", [topAddress.id, witness1.id]);
    witness1.addressId = topAddress.id;
  }

  // The second witness is described by first name + street, which must also
  // resolve to exactly one person.
  const witness2Street = rng.pick(
    streets.filter((s) => s.id !== witnessStreet.id && s.districtId === crimeDistrict.id),
  );
  const w2Addresses = addresses.filter((a) => a.streetId === witness2Street.id);
  const witness2 = rng.pick(
    people.filter(
      (p) => p.id !== culprit.id && p.id !== victim.id && p.id !== witness1.id &&
        p.id !== mastermind.id,
    ),
  );
  const witness2Home = rng.pick(w2Addresses);
  db.run("UPDATE people SET address_id = ? WHERE id = ?", [witness2Home.id, witness2.id]);
  witness2.addressId = witness2Home.id;
  // Anyone else on that street sharing the given name gets rehoused.
  for (const p of people) {
    if (p.id === witness2.id || p.first !== witness2.first) continue;
    const addr = addresses.find((a) => a.id === p.addressId);
    if (addr?.streetId !== witness2Street.id) continue;
    const spare = rng.pick(addresses.filter((a) => a.streetId !== witness2Street.id));
    db.run("UPDATE people SET address_id = ? WHERE id = ?", [spare.id, p.id]);
    p.addressId = spare.id;
  }

  const officers = ["D.I. Rourke", "D.S. Mbeki", "Sgt. Callander", "D.C. Okonkwo", "Sgt. Pritchard"];
  const interviewRows: SqlValue[][] = [];
  const pushInterview = (personId: number, offsetDays: number, transcript: string) =>
    interviewRows.push([
      interviewRows.length + 1,
      personId,
      dayStamp(crimeAt + offsetDays * DAY),
      rng.pick(officers),
      transcript,
    ]);

  pushInterview(
    witness1.id,
    1,
    `I'd gone out to the yard to see to the bins — past eleven, near enough — when a man came ` +
      `out the side of ${venueKind} at a fair clip. Heavyset. No hat. He had a kit bag over his ` +
      `shoulder with the badge of ${gymName} on it, and I know that badge, my brother-in-law ` +
      `swims there. His member card was hanging off the strap, plain as day. It started ${memberPrefix}. ` +
      `I've a head for numbers, always have had. I couldn't tell you his face. I could tell you ` +
      `that card.`,
  );
  pushInterview(
    witness2.id,
    1,
    `I heard the shouting from my window, then a motor turning over on ${crimeStreet.name}. ` +
      `It came past me close enough to touch: ${culpritColour}, a big thing, sitting low at the back. ` +
      `The plate had ${plateFragment} in the middle of it — I'd swear to that in front of anybody. ` +
      `No, I never saw the driver, only his elbow on the sill. He took the corner without braking.`,
  );
  pushInterview(
    culprit.id,
    2,
    `I was nowhere near ${crimeDistrict.name}. I was stood at ${crimeStation.name} waiting on the ` +
      `last tram and you can look at my card if you like. My telephone rang earlier that evening, ` +
      `about ${pad(new Date(hireCallAt).getUTCHours())}:${pad(new Date(hireCallAt).getUTCMinutes())} ` +
      `— a man's voice, very calm, very polite. Business. I'll not say what business, and you'll ` +
      `not make me. He paid what he said he'd pay, which is more than most.`,
  );
  pushInterview(
    mastermind.id,
    3,
    `${victim.name}? I knew the name, of course — everyone at the Exchange knew the name. We had ` +
      `words once about a schedule of accounts and that was the end of it. I keep my books open ` +
      `and my conscience likewise. Whatever happened in ${crimeDistrict.name} is a matter for you ` +
      `people, not for me. Now, unless there's a charge, I've a meeting at four.`,
  );

  const canvassLines = [
    "I heard nothing at all. Our walls are three bricks thick and thank God for it.",
    "There was a dog barking round about then. There's always a dog barking.",
    "I was on shift until six in the morning. Fifty men will tell you the same.",
    "A woman was selling flowers on the corner earlier. She'd be gone by that hour.",
    "I saw a bicycle go past with no lamp. I've complained about that before.",
    "My husband says I imagine things, so I'll not say what I think I saw.",
    "The tram was late. The tram is always late. That's all I know about that night.",
    "Somebody had been at the lock on our coal shed. Different matter, I suppose.",
    "I keep to myself. You'd do well to do the same round here.",
    "I remember the fog. You couldn't see the far kerb, never mind a face.",
  ];
  const canvassed = rng.sample(
    people.filter(
      (p) =>
        p.id !== culprit.id && p.id !== victim.id && p.id !== witness1.id &&
        p.id !== witness2.id && p.id !== mastermind.id,
    ),
    Math.round(240 * scale),
  );
  for (const p of canvassed) {
    pushInterview(p.id, rng.int(1, 6), rng.pick(canvassLines));
  }
  rowCount += bulkInsert(
    db,
    "INSERT INTO interviews (id, person_id, taken_on, officer, transcript) VALUES (?, ?, ?, ?, ?)",
    interviewRows,
  );

  // ------------------------------------------------------------ press archive
  const pressRows: SqlValue[][] = [];
  for (let i = 0; i < 160; i++) {
    const template = rng.pick(bank.HEADLINE_TEMPLATES);
    const headline = template
      .replace("{DISTRICT}", rng.pick(districts).name.toUpperCase())
      .replace("{NAME}", rng.pick(people).name.toUpperCase());
    pressRows.push([
      i + 1,
      dayStamp(windowStart + rng.int(0, 56) * DAY),
      headline,
      `Our correspondent writes from ${rng.pick(districts).name}. ` +
        `${rng.pick(people).name}, ${rng.pick(bank.OCCUPATIONS)}, told this paper that the ` +
        `matter was "a disgrace and no mistake". The Board declined to comment.`,
    ]);
  }
  // The motive, printed in black and white a month before the murder.
  pressRows.push([
    pressRows.length + 1,
    dayStamp(crimeAt - 26 * DAY),
    `QUESTIONS OVER ${crimeDistrict.name.toUpperCase()} LAND DEAL`,
    `${mastermind.name} of ${districts[mastermind.districtId - 1].name} again refused to answer ` +
      `questions about the ${crimeDistrict.name} wharf acquisition. The auditor appointed to the ` +
      `file, ${victim.name}, is understood to have written to the Board twice. "There is a ` +
      `discrepancy and it is not a small one," ${victim.name} is reported to have said. ` +
      `${mastermind.name} called the suggestion "a slander got up by idle men".`,
  ]);
  pressRows.push([
    pressRows.length + 1,
    dayStamp(crimeAt + 1 * DAY),
    `AUDITOR FOUND DEAD IN ${crimeDistrict.name.toUpperCase()}`,
    `The body of ${victim.name} was discovered shortly before midnight at ${venue}. ` +
      `Police are treating the death as suspicious and appeal for witnesses. The ${crimeDistrict.name} ` +
      `wharf file, on which the deceased was working, is understood to be incomplete.`,
  ]);
  rowCount += bulkInsert(
    db,
    "INSERT INTO press_archive (id, published_on, headline, body) VALUES (?, ?, ?, ?)",
    pressRows,
  );

  // --------------------------------------------------------------- case files
  const caseNo = `H-${1928}-${pad(rng.int(100, 999), 3)}`;
  const summary =
    `HALVARD PRECINCT — MURDER FILE ${caseNo}\n\n` +
    `At approximately ${stamp(crimeAt).slice(11, 16)} on ${dayStamp(crimeAt)}, ${victim.name} ` +
    `(${rng.int(34, 61)}, ${rng.pick(bank.OCCUPATIONS)}) was found dead at ${venue}, ` +
    `${crimeDistrict.name} — ${venueKind}. The street door was locked from within. The side ` +
    `door stood open.\n\n` +
    `Two witnesses gave statements at the scene. The constable who took their particulars has ` +
    `since been posted to the river division and the statement index was never cross-referenced ` +
    `against the canvass. What survives of his notebook says only this:\n\n` +
    `  · WITNESS ONE lives at the last house on ${witnessStreet.name} — the highest number ` +
    `on that street.\n` +
    `  · WITNESS TWO gave her first name as ${witness2.first}. She lives somewhere on ` +
    `${witness2Street.name}.\n\n` +
    `Both statements are in the interview file under their own names. Find them, then find me ` +
    `the man who did this — and the man who paid for it.\n\n` +
    `— Det. Insp. Rourke`;

  db.run(
    `INSERT INTO case_files (id, case_no, offense, occurred_on, district_id, venue, victim_id, summary)
     VALUES (1, ?, 'homicide', ?, ?, ?, ?, ?)`,
    [caseNo, stamp(crimeAt), crimeDistrict.id, venue, victim.id, summary],
  );
  rowCount++;
  // A few open files alongside it, so the drawer isn't a one-page drawer.
  const otherOffenses = [
    ["burglary", "forced the rear window, took a wireless set and a coat"],
    ["arson", "seat of the fire was a paraffin store; no casualties"],
    ["fraud", "false weights at two market stalls; summons issued"],
    ["assault", "a fight outside a public house; both parties bound over"],
  ];
  otherOffenses.forEach(([offense, note], i) => {
    const d = rng.pick(districts);
    const p = rng.pick(people);
    db.run(
      `INSERT INTO case_files (id, case_no, offense, occurred_on, district_id, venue, victim_id, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        i + 2,
        `H-1928-${pad(rng.int(100, 999), 3)}`,
        offense,
        stamp(crimeAt - rng.int(3, 50) * DAY),
        d.id,
        `${rng.int(1, 60)} ${rng.pick(streets.filter((s) => s.districtId === d.id)).name}`,
        p.id,
        `Reported ${offense}: ${note}. No further action pending.`,
      ],
    );
    rowCount++;
  });

  db.exec("COMMIT");

  // ------------------------------------------------------------- full text
  let ftsAvailable = true;
  try {
    db.exec(FTS_SQL);
  } catch {
    ftsAvailable = false;
  }

  // ------------------------------------------------- integrity: is it solvable?
  report(0.94, "Checking the case holds together");
  const checks = enforceSolvability(db, {
    gymName,
    memberPrefix,
    culpritColour,
    plateFragment,
    culpritId: culprit.id,
    mastermindId: mastermind.id,
    witness1Id: witness1.id,
    witness2Id: witness2.id,
    witnessStreet: witnessStreet.name,
    witness2Street: witness2Street.name,
    witness2First: witness2.first,
  });

  // ------------------------------------------------------- hints and solution
  const salt = opts.seed;
  const hints = [
    "Every case starts with the paperwork. There is exactly one homicide in `case_files` — read its summary in full before you touch anything else.",
    "The report identifies the witnesses by where they live, not by name. You will need `people` → `addresses` → `streets`. \"The last house\" means the highest house number on that street.",
    "The two statements give you two half-facts: the first three characters of a gym member card, and three characters from a car plate. Each half matches several people. Only one person matches both — join `memberships` and `vehicles` on the same person.",
    "Your man was canvassed like everybody else, and he talks too much. Read his own interview, then look in `phone_calls` for who rang him that evening — and in `bank_transfers` for who paid him twice.",
    "Still stuck? The motive was printed in the newspaper a month before the murder. Search `press_archive` for the victim's name.",
  ];
  bulkInsert(
    db,
    "INSERT INTO case_hints (step, payload) VALUES (?, ?)",
    hints.map((h, i) => [i + 1, obfuscate(h, salt)]),
  );

  const epilogue =
    `${culprit.name} — ${rng.pick(bank.OCCUPATIONS)} by trade, ${gymName} three nights a week — ` +
    `was picked up at ${stamp(crimeAt + 9 * DAY).slice(11, 16)} on a Tuesday, still driving the ` +
    `${culpritColour} ${culpritMake} ${culpritModel} with ${culpritPlate} on the plate. He said ` +
    `nothing for eleven hours. Then he said a name.\n\n` +
    `${mastermind.name} was arrested at the Exchange the following morning. Two payments of ` +
    `"consultancy", six days either side of the murder, and a telephone call at ` +
    `${stamp(hireCallAt).slice(11, 16)} that no amount of counsel could explain away. The ` +
    `${crimeDistrict.name} wharf file went to the Board complete, in the end. ` +
    `${victim.name} would have appreciated that much.`;

  db.run(
    "INSERT INTO case_solution (id, culprit_token, mastermind_token, epilogue_token) VALUES (1, ?, ?, ?)",
    [
      obfuscate(String(culprit.id), salt),
      obfuscate(String(mastermind.id), salt),
      obfuscate(epilogue, salt),
    ],
  );
  rowCount += hints.length + 1;

  report(1, "Case ready");
  return {
    briefing: {
      seed: opts.seed,
      caseNo,
      offense: "homicide",
      venue,
      district: crimeDistrict.name,
      occurredOn: stamp(crimeAt),
      summary,
      victim: victim.name,
    },
    rowCount,
    checks,
    ftsAvailable,
  };
}

interface SolvabilityFacts {
  gymName: string;
  memberPrefix: string;
  culpritColour: string;
  plateFragment: string;
  culpritId: number;
  mastermindId: number;
  witness1Id: number;
  witness2Id: number;
  witnessStreet: string;
  witness2Street: string;
  witness2First: string;
}

/**
 * Runs the canonical solution path and repairs the city until every step is
 * unambiguous. Random noise will occasionally produce a second person who
 * matches a clue perfectly; rather than reject the seed we mutate the noise,
 * which keeps every seed playable.
 */
function enforceSolvability(db: DbLike, f: SolvabilityFacts): IntegrityCheck[] {
  const checks: IntegrityCheck[] = [];

  const witness1Sql = `
    SELECT p.id FROM people p
      JOIN addresses a ON a.id = p.address_id
      JOIN streets s ON s.id = a.street_id
     WHERE s.name = '${f.witnessStreet}'
       AND a.number = (SELECT MAX(number) FROM addresses x WHERE x.street_id = s.id)`;
  const witness2Sql = `
    SELECT p.id FROM people p
      JOIN addresses a ON a.id = p.address_id
      JOIN streets s ON s.id = a.street_id
     WHERE s.name = '${f.witness2Street}' AND p.name LIKE '${f.witness2First} %'`;
  const suspectSql = `
    SELECT p.id FROM people p
      JOIN memberships m ON m.person_id = p.id
      JOIN orgs o ON o.id = m.org_id
      JOIN vehicles v ON v.owner_id = p.id
     WHERE o.name = '${f.gymName}'
       AND m.member_no LIKE '${f.memberPrefix}%'
       AND v.colour = '${f.culpritColour}'
       AND v.plate LIKE '%${f.plateFragment}%'`;
  // Deliberately *not* filtered by time: whichever way a player narrows the
  // call log, the intersection of "rang him" and "paid him" must be one man.
  const mastermindSql = `
    SELECT DISTINCT caller.id FROM phone_calls c
      JOIN people caller ON caller.phone = c.caller_phone
      JOIN people target ON target.phone = c.callee_phone
      JOIN bank_transfers t ON t.from_person = caller.id AND t.to_person = target.id
     WHERE target.id = ${f.culpritId}`;

  const step = (
    label: string,
    sql: string,
    expectedId: number,
    repair: (extraId: number) => void,
  ) => {
    let repaired = 0;
    let ids: number[] = [];
    for (let attempt = 0; attempt < 8; attempt++) {
      ids = db.all<{ id: number }>(sql).map((r) => r.id);
      const extras = ids.filter((id) => id !== expectedId);
      if (!extras.length) break;
      for (const extra of extras) {
        repair(extra);
        repaired++;
      }
    }
    checks.push({ label, sql: sql.trim(), found: ids.length, expected: 1, repaired });
  };

  step("Witness one is the sole resident of the last house", witness1Sql, f.witness1Id, (id) => {
    const spare = db.one<{ id: number }>(
      `SELECT a.id FROM addresses a JOIN streets s ON s.id = a.street_id
        WHERE s.name <> '${f.witnessStreet}'
          AND NOT EXISTS (SELECT 1 FROM people p WHERE p.address_id = a.id)
        LIMIT 1`,
    );
    if (spare) db.run("UPDATE people SET address_id = ? WHERE id = ?", [spare.id, id]);
  });

  step("Witness two is uniquely named on her street", witness2Sql, f.witness2Id, (id) => {
    const spare = db.one<{ id: number }>(
      `SELECT a.id FROM addresses a JOIN streets s ON s.id = a.street_id
        WHERE s.name <> '${f.witness2Street}'
          AND NOT EXISTS (SELECT 1 FROM people p WHERE p.address_id = a.id)
        LIMIT 1`,
    );
    if (spare) db.run("UPDATE people SET address_id = ? WHERE id = ?", [spare.id, id]);
  });

  step("Gym card prefix + plate fragment identify one man", suspectSql, f.culpritId, (id) => {
    // Break the coincidence by renumbering the impostor's member card.
    db.run(
      `UPDATE memberships SET member_no = 'ZZ' || substr(member_no, 3)
        WHERE person_id = ? AND member_no LIKE ?`,
      [id, `${f.memberPrefix}%`],
    );
  });

  step("Call + payment identify one paymaster", mastermindSql, f.mastermindId, (id) => {
    db.run(
      `DELETE FROM bank_transfers WHERE from_person = ? AND to_person = ? AND memo <> 'consultancy'`,
      [id, f.culpritId],
    );
  });

  return checks;
}
