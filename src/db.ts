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
	 * Retired interns lost their Sprite to make room; their memory and Wall entry stay. Promoted ones are long-lived
	 * employees between check-ins: they keep their desk and HR wakes them to work on their goal.
	 */
	status: Schema.Literals(["working", "fired", "retired", "promoted"]),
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
	/** A promoted employee's standing goal; null for a plain intern. */
	goal: Schema.NullOr(Schema.String),
	/** A promoted employee's rank: regular checks in often and thinks ahead; lead works longer, less often, and manages interns. */
	rank: Schema.NullOr(Schema.Literals(["regular", "lead"])),
	/** When HR next wakes a promoted employee for a work session. */
	nextCheckIn: Schema.NullOr(Schema.Number),
});
export type Intern = typeof Intern.Type;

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
});
export type Desk = typeof Desk.Type;
const decodeDesks = Schema.decodeUnknownEffect(Schema.Array(Desk));

/** Something that wakes a promoted employee early: a POST to its webhook URL, or a message in the channel with a phrase. */
export const Trigger = Schema.Struct({
	id: Schema.String,
	intern: Schema.Int,
	kind: Schema.Literals(["webhook", "keyword"]),
	/** For keyword: comma-separated phrases, any of which matches (case-insensitive). */
	phrases: Schema.NullOr(Schema.String),
	/** For webhook: the secret part of its URL. */
	secret: Schema.NullOr(Schema.String),
	note: Schema.String,
	createdAt: Schema.Number,
});
export type Trigger = typeof Trigger.Type;
const decodeTriggers = Schema.decodeUnknownEffect(Schema.Array(Trigger));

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
		/** Promoted employees between check-ins, the one due soonest first. */
		readonly promoted: Effect.Effect<ReadonlyArray<Intern>>;
		/** Fired interns still on a Sprite of their own from before desks existed. */
		readonly legacyFired: Effect.Effect<ReadonlyArray<Intern>>;
		readonly desks: Effect.Effect<ReadonlyArray<Desk>>;
		triggersOf(intern: number): Effect.Effect<ReadonlyArray<Trigger>>;
		triggerBySecret(secret: string): Effect.Effect<Option.Option<Trigger>>;
		readonly keywordTriggers: Effect.Effect<ReadonlyArray<Trigger>>;
		addTrigger(trigger: Trigger): Effect.Effect<void>;
		/** Deletes one of an intern's triggers; false when they have none by that ID. */
		removeTrigger(intern: number, id: string): Effect.Effect<boolean>;
		clearTriggers(intern: number): Effect.Effect<void>;
		saveDesk(desk: Desk): Effect.Effect<void>;
		readonly all: Effect.Effect<ReadonlyArray<Intern>>;
		update(number: number, patch: Partial<Intern>): Effect.Effect<void>;
		/** Marks an event ID as seen; false if it was already. Slack retries deliveries. */
		claimEvent(eventId: string): Effect.Effect<boolean>;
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

			const triggers = (query: Effect.Effect<ReadonlyArray<unknown>, unknown>) =>
				query.pipe(Effect.flatMap(decodeTriggers), Effect.orDie);

			return Interns.of({
				triggersOf: (intern) => triggers(sql`SELECT * FROM triggers WHERE intern = ${intern} ORDER BY createdAt`),
				triggerBySecret: (secret) =>
					triggers(sql`SELECT * FROM triggers WHERE secret = ${secret}`).pipe(
						Effect.map((xs) => Option.fromNullishOr(xs[0])),
					),
				keywordTriggers: triggers(sql`SELECT * FROM triggers WHERE kind = 'keyword'`),
				addTrigger: (trigger) => sql`INSERT INTO triggers ${sql.insert(trigger)}`.pipe(Effect.asVoid, Effect.orDie),
				removeTrigger: (intern, id) =>
					sql`DELETE FROM triggers WHERE intern = ${intern} AND id = ${id} RETURNING id`.pipe(
						Effect.map((r) => r.length > 0),
						Effect.orDie,
					),
				clearTriggers: (intern) => sql`DELETE FROM triggers WHERE intern = ${intern}`.pipe(Effect.asVoid, Effect.orDie),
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
				promoted: rows(sql`SELECT * FROM interns WHERE status = 'promoted' ORDER BY nextCheckIn`),
				legacyFired: rows(
					sql`SELECT * FROM interns WHERE status = 'fired' AND sprite NOT LIKE 'intern-desk-%' ORDER BY firedAt ASC`,
				),
				desks: sql`SELECT * FROM desks ORDER BY name`.pipe(Effect.flatMap(decodeDesks), Effect.orDie),
				saveDesk: (desk) =>
					sql`INSERT INTO desks ${sql.insert(desk)} ON CONFLICT (name) DO UPDATE SET golden = excluded.golden, occupant = excluded.occupant`.pipe(
						Effect.asVoid,
						Effect.orDie,
					),
				all: rows(sql`SELECT * FROM interns ORDER BY hiredAt DESC`),
				update: (number, patch) =>
					sql`UPDATE interns SET ${sql.update(patch)} WHERE number = ${number}`.pipe(Effect.asVoid, Effect.orDie),
				claimEvent: (eventId) =>
					sql`INSERT OR IGNORE INTO slack_events (id, at) VALUES (${eventId}, ${Date.now()}) RETURNING id`.pipe(
						Effect.map((r) => r.length > 0),
						Effect.orDie,
					),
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
		"0007_promotions": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`ALTER TABLE interns ADD COLUMN goal TEXT`;
			yield* sql`ALTER TABLE interns ADD COLUMN rank TEXT`;
			yield* sql`ALTER TABLE interns ADD COLUMN nextCheckIn INTEGER`;
		}),
		"0008_triggers": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			yield* sql`
				CREATE TABLE triggers (
					id TEXT PRIMARY KEY,
					intern INTEGER NOT NULL,
					kind TEXT NOT NULL,
					phrases TEXT,
					secret TEXT UNIQUE,
					note TEXT NOT NULL,
					createdAt INTEGER NOT NULL
				)
			`;
			yield* sql`CREATE INDEX triggers_intern ON triggers (intern)`;
		}),
	}),
});

export const DbLive = Layer.unwrap(
	Effect.gen(function* () {
		const { dataDir } = yield* AppConfig;
		return Migrations.pipe(Layer.provideMerge(SqliteClient.layer({ filename: `${dataDir}/front-desk.sqlite` })));
	}),
);
