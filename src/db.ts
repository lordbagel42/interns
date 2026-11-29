import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { AppConfig } from "./config.ts";
import type { Persona } from "./persona.ts";

/** One hired intern, current or former. The Pi Durable conversation holds its memory; this row holds HR's records. */
export const Intern = Schema.Struct({
	number: Schema.Int,
	name: Schema.String,
	emoji: Schema.String,
	quirk: Schema.String,
	school: Schema.String,
	sprite: Schema.String,
	conversationId: Schema.Int,
	/**
	 * `on_leave` interns wait for an event in the database, with no desk; HR claims them a fresh one at the wake.
	 * Retired interns lost their Sprite to make room; their memory and Wall entry stay.
	 */
	status: Schema.Literals(["working", "fired", "retired", "on_leave"]),
	channel: Schema.String,
	threadTs: Schema.String,
	requester: Schema.String,
	jobTitle: Schema.NullOr(Schema.String),
	mood: Schema.NullOr(Schema.Literals(["smug", "fine", "panicking", "failed"])),
	lastWords: Schema.NullOr(Schema.String),
	hiredAt: Schema.Number,
	firedAt: Schema.NullOr(Schema.Number),
	/** Total time on the clock across every stint. */
	tenureMs: Schema.Number,
	rehires: Schema.Int,
	/** The network policy the Sprite had before its badge was revoked, as JSON. */
	networkPolicy: Schema.NullOr(Schema.String),
	/** Secret part of the intern's read-only transcript URL. */
	viewKey: Schema.String,
	/** The coordinator's number for everyone on a team, the coordinator included; null for an intern working alone. */
	team: Schema.NullOr(Schema.Int),
});
export type Intern = typeof Intern.Type;

/** Why and when HR wakes an intern on leave. `trigger` is JSON, so a later kind keeps its own fields. */
export const Leave = Schema.Struct({
	id: Schema.Int,
	intern: Schema.Int,
	channel: Schema.String,
	threadTs: Schema.String,
	/** A Trigger from leave.ts, as JSON. */
	trigger: Schema.String,
	/** What the intern does when HR wakes them; the intern writes it before the leave starts. */
	task: Schema.String,
	/** When HR wakes them, in milliseconds since the epoch. */
	firesAt: Schema.Number,
	state: Schema.Literals(["waiting", "woken", "cancelled"]),
});
export type Leave = typeof Leave.Type;
const decodeLeaves = Schema.decodeUnknownEffect(Schema.Array(Leave));

export const personaOf = (i: Intern): Persona => ({
	name: i.name,
	number: i.number,
	emoji: i.emoji,
	quirk: i.quirk,
	school: i.school,
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Intern));

/** A reusable intern Sprite. Set up once, checkpointed as `golden`, and restored to it for each new occupant. */
export const Desk = Schema.Struct({
	name: Schema.String,
	golden: Schema.String,
	/** The intern at this desk now, or the fired one whose files are still on it. */
	occupant: Schema.NullOr(Schema.Int),
	/** Why the desk is out of order, such as an Amp thread testing on it; HR assigns nobody to it meanwhile. */
	outOfOrder: Schema.NullOr(Schema.String),
	outOfOrderSince: Schema.NullOr(Schema.Number),
});
export type Desk = typeof Desk.Type;
const decodeDesks = Schema.decodeUnknownEffect(Schema.Array(Desk));

export class Interns extends Context.Service<
	Interns,
	{
		readonly nextNumber: Effect.Effect<number>;
		insert(intern: Intern): Effect.Effect<void>;
		byNumber(number: number): Effect.Effect<Option.Option<Intern>>;
		/** The newest intern hired into a Slack thread. */
		byThread(channel: string, threadTs: string): Effect.Effect<Option.Option<Intern>>;
		/** Everyone ever hired into a Slack thread, oldest first: a team, or one intern and their rehires. */
		inThread(channel: string, threadTs: string): Effect.Effect<ReadonlyArray<Intern>>;
		/** A team by its coordinator's number, coordinator first. */
		onTeam(team: number): Effect.Effect<ReadonlyArray<Intern>>;
		byViewKey(key: string): Effect.Effect<Option.Option<Intern>>;
		byName(name: string): Effect.Effect<ReadonlyArray<Intern>>;
		readonly working: Effect.Effect<ReadonlyArray<Intern>>;
		/** Fired interns still on a Sprite of their own from before desks existed. */
		readonly legacyFired: Effect.Effect<ReadonlyArray<Intern>>;
		readonly desks: Effect.Effect<ReadonlyArray<Desk>>;
		saveDesk(desk: Pick<Desk, "name" | "golden" | "occupant">): Effect.Effect<void>;
		/** Takes a desk out of order with a note, or back into service with null. */
		setOutOfOrder(name: string, note: string | null): Effect.Effect<void>;
		readonly all: Effect.Effect<ReadonlyArray<Intern>>;
		update(number: number, patch: Partial<Intern>): Effect.Effect<void>;
		/** Marks an event ID as seen; false if it was already. Slack retries deliveries. */
		claimEvent(eventId: string): Effect.Effect<boolean>;
		/** Records what HR did with a claimed event, such as why it ignored it. */
		noteEvent(eventId: string, outcome: string): Effect.Effect<void>;
		/** Hire requests (Slack message events, as JSON) whose intern is not on record yet, by channel:threadTs. */
		savePendingHire(key: string, event: string): Effect.Effect<void>;
		dropPendingHire(key: string): Effect.Effect<void>;
		readonly pendingHires: Effect.Effect<ReadonlyArray<{ key: string; event: string; at: number }>>;
		/** Leaves still waiting for their event, soonest first. */
		readonly leaves: Effect.Effect<ReadonlyArray<Leave>>;
		/** The leave an intern is waiting on, if any. */
		leaveOf(intern: number): Effect.Effect<Option.Option<Leave>>;
		/** Records a leave; returns its ID. */
		saveLeave(leave: Omit<Leave, "id" | "state">): Effect.Effect<number>;
		/** Takes a leave off the list: woken by its event, or cancelled before it. False when it was already off. */
		endLeave(id: number, state: "woken" | "cancelled"): Effect.Effect<boolean>;
	}
>()("interns/Interns") {
	static readonly layer = Layer.effect(
		Interns,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const rows = (query: Effect.Effect<ReadonlyArray<unknown>, unknown>) =>
				query.pipe(Effect.flatMap(decodeRows), Effect.orDie);
			const one = (query: Effect.Effect<ReadonlyArray<unknown>, unknown>) =>
				rows(query).pipe(Effect.map((xs) => Option.fromNullishOr(xs[0])));

			return Interns.of({
				nextNumber: sql<{
					n: number | null;
				}>`SELECT MAX(number) AS n FROM interns`.pipe(
					Effect.map(([row]) => (row?.n ?? 0) + 1),
					Effect.orDie,
				),
				insert: (intern) => sql`INSERT INTO interns ${sql.insert(intern)}`.pipe(Effect.asVoid, Effect.orDie),
				byNumber: (number) => one(sql`SELECT * FROM interns WHERE number = ${number}`),
				byThread: (channel, threadTs) =>
					one(
						sql`SELECT * FROM interns WHERE channel = ${channel} AND threadTs = ${threadTs} ORDER BY hiredAt DESC LIMIT 1`,
					),
				onTeam: (team) => rows(sql`SELECT * FROM interns WHERE team = ${team} ORDER BY hiredAt, number`),
				inThread: (channel, threadTs) =>
					rows(
						sql`SELECT * FROM interns WHERE channel = ${channel} AND threadTs = ${threadTs} ORDER BY hiredAt, number`,
					),
				byViewKey: (key) => one(sql`SELECT * FROM interns WHERE viewKey = ${key}`),
				byName: (name) => rows(sql`SELECT * FROM interns WHERE lower(name) = lower(${name}) ORDER BY hiredAt DESC`),
				working: rows(sql`SELECT * FROM interns WHERE status = 'working'`),
				legacyFired: rows(
					sql`SELECT * FROM interns WHERE status = 'fired' AND sprite NOT LIKE 'intern-desk-%' ORDER BY firedAt ASC`,
				),
				desks: sql`SELECT * FROM desks ORDER BY name`.pipe(Effect.flatMap(decodeDesks), Effect.orDie),
				saveDesk: ({ name, golden, occupant }) =>
					sql`INSERT INTO desks ${sql.insert({ name, golden, occupant })} ON CONFLICT (name) DO UPDATE SET golden = excluded.golden, occupant = excluded.occupant`.pipe(
						Effect.asVoid,
						Effect.orDie,
					),
				setOutOfOrder: (name, note) =>
					sql`UPDATE desks SET outOfOrder = ${note}, outOfOrderSince = ${note === null ? null : Date.now()} WHERE name = ${name}`.pipe(
						Effect.asVoid,
						Effect.orDie,
					),
				all: rows(sql`SELECT * FROM interns ORDER BY hiredAt DESC`),
				update: (number, patch) =>
					sql`UPDATE interns SET ${sql.update(patch)} WHERE number = ${number}`.pipe(Effect.asVoid, Effect.orDie),
				savePendingHire: (key, event) =>
					sql`INSERT OR REPLACE INTO pending_hires (key, event, at) VALUES (${key}, ${event}, ${Date.now()})`.pipe(
						Effect.orDie,
						Effect.asVoid,
					),
				dropPendingHire: (key) => sql`DELETE FROM pending_hires WHERE key = ${key}`.pipe(Effect.orDie, Effect.asVoid),
				pendingHires: sql<{ key: string; event: string; at: number }>`SELECT key, event, at FROM pending_hires`.pipe(
					Effect.orDie,
				),
				leaves: sql`SELECT * FROM leaves WHERE state = 'waiting' ORDER BY firesAt`.pipe(
					Effect.flatMap(decodeLeaves),
					Effect.orDie,
				),
				leaveOf: (intern) =>
					sql`SELECT * FROM leaves WHERE intern = ${intern} AND state = 'waiting' ORDER BY firesAt DESC LIMIT 1`.pipe(
						Effect.flatMap(decodeLeaves),
						Effect.orDie,
						Effect.map((xs) => Option.fromNullishOr(xs[0])),
					),
				saveLeave: (leave) =>
					sql`INSERT INTO leaves ${sql.insert({ ...leave, state: "waiting" })} RETURNING id`.pipe(
						Effect.map((rows) => Number((rows[0] as { id: number }).id)),
						Effect.orDie,
					),
				endLeave: (id, state) =>
					sql`UPDATE leaves SET state = ${state} WHERE id = ${id} AND state = 'waiting' RETURNING id`.pipe(
						Effect.map((rows) => rows.length > 0),
						Effect.orDie,
					),
				claimEvent: (eventId) =>
					sql`INSERT OR IGNORE INTO slack_events (id, at) VALUES (${eventId}, ${Date.now()}) RETURNING id`.pipe(
						Effect.map((r) => r.length > 0),
						Effect.orDie,
					),
				noteEvent: (eventId, outcome) =>
					sql`UPDATE slack_events SET outcome = ${outcome} WHERE id = ${eventId}`.pipe(Effect.asVoid, Effect.ignore),
			});
		}),
	);
}

const Migrations = SqliteMigrator.layer({
	loader: SqliteMigrator.fromRecord({
		"0001_interns": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				CREATE TABLE interns (
					number INTEGER PRIMARY KEY,
					name TEXT NOT NULL,
					emoji TEXT NOT NULL,
					quirk TEXT NOT NULL,
					school TEXT NOT NULL,
					sprite TEXT NOT NULL,
					conversationId INTEGER NOT NULL,
					status TEXT NOT NULL,
					channel TEXT NOT NULL,
					threadTs TEXT NOT NULL,
					requester TEXT NOT NULL,
					jobTitle TEXT,
					mood TEXT,
					lastWords TEXT,
					hiredAt INTEGER NOT NULL,
					firedAt INTEGER,
					tenureMs INTEGER NOT NULL DEFAULT 0,
					rehires INTEGER NOT NULL DEFAULT 0,
					networkPolicy TEXT
				)
			`;
			yield* sql`CREATE INDEX interns_thread ON interns (channel, threadTs)`;
			yield* sql`CREATE TABLE slack_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL)`;
		}),
		"0002_view_keys": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`ALTER TABLE interns ADD COLUMN viewKey TEXT NOT NULL DEFAULT ''`;
			yield* sql`UPDATE interns SET viewKey = lower(hex(randomblob(16)))`;
			yield* sql`CREATE UNIQUE INDEX interns_view_key ON interns (viewKey)`;
		}),
		"0003_desks": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`CREATE TABLE desks (name TEXT PRIMARY KEY, golden TEXT NOT NULL, occupant INTEGER)`;
		}),
		// Numbers used to start at 4,817; renumber everyone from 1 in hiring order.
		"0004_number_from_one": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`CREATE TEMP TABLE renumber AS SELECT number AS old, ROW_NUMBER() OVER (ORDER BY number) AS new FROM interns`;
			yield* sql`UPDATE desks SET occupant = (SELECT new FROM renumber WHERE old = occupant) WHERE occupant IS NOT NULL`;
			// Through negatives, so no new number collides with an old one mid-update.
			yield* sql`UPDATE interns SET number = -(SELECT new FROM renumber WHERE old = number)`;
			yield* sql`UPDATE interns SET number = -number`;
			yield* sql`DROP TABLE renumber`;
		}),
		"0005_cards": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// Each OpenUI card's program and $state, by "channel:ts", so its buttons keep working across restarts.
			yield* sql`CREATE TABLE cards (id TEXT PRIMARY KEY, source TEXT NOT NULL, state TEXT NOT NULL)`;
		}),
		"0006_teams": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`ALTER TABLE interns ADD COLUMN team INTEGER`;
		}),
		"0007_back_office_threads": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// HR back office conversation for each Slack thread an admin asked it something in.
			yield* sql`CREATE TABLE back_office_threads (channel TEXT NOT NULL, threadTs TEXT NOT NULL, conversationId INTEGER NOT NULL, PRIMARY KEY (channel, threadTs))`;
		}),
		"0008_pending_hires": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// A hire a restart cut off before its intern was on record; the next front desk replays it.
			yield* sql`CREATE TABLE pending_hires (key TEXT PRIMARY KEY, event TEXT NOT NULL, at INTEGER NOT NULL)`;
		}),
		"0009_out_of_order": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`ALTER TABLE desks ADD COLUMN outOfOrder TEXT`;
			yield* sql`ALTER TABLE desks ADD COLUMN outOfOrderSince INTEGER`;
		}),
		"0010_leaves": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// An intern on leave: the event they wait for, the task they left for themselves, and the state of that wait.
			// This table is in front-desk.sqlite, which Litestream streams to R2, so a leave outlives a restart and a lost
			// volume. The intern keeps no desk: the desk is free to take and to wipe, and the wake claims a fresh one.
			yield* sql`CREATE TABLE leaves (
				id INTEGER PRIMARY KEY,
				intern INTEGER NOT NULL,
				channel TEXT NOT NULL,
				threadTs TEXT NOT NULL,
				trigger TEXT NOT NULL,
				task TEXT NOT NULL,
				firesAt INTEGER NOT NULL,
				state TEXT NOT NULL
			)`;
			yield* sql`CREATE INDEX leaves_waiting ON leaves (state, firesAt)`;
		}),
		"0011_event_outcomes": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			// Why HR answered or ignored each Slack message, for questions after Fly's log buffer has rolled over.
			yield* sql`ALTER TABLE slack_events ADD COLUMN outcome TEXT`;
		}),
	}),
});

export const DbLive = Layer.unwrap(
	Effect.gen(function* () {
		const { dataDir } = yield* AppConfig;
		return Migrations.pipe(Layer.provideMerge(SqliteClient.layer({ filename: `${dataDir}/front-desk.sqlite` })));
	}),
);
