export type Persona = {
	readonly name: string;
	readonly number: number;
	/** Slack emoji shortcode without colons, the intern's signature emoji in what they say. */
	readonly emoji: string;
	readonly quirk: string;
	readonly school: string;
};

export type Mood = "smug" | "fine" | "panicking" | "failed";

/** Names for the fallback hire. HR gives each intern a new name, so this list never repeats a name. */
const NAMES = [
	"Brayden",
	"Kaylee",
	"Jaxon",
	"Madisyn",
	"Tanner",
	"Brooklynn",
	"Colton",
	"Mackenzie",
	"Hunter",
	"Paisley",
	"Ryder",
	"Skyler",
	"Trent",
	"Addison",
	"Chase",
	"Kinsley",
	"Garrett",
	"Mckenna",
	"Dalton",
	"Aubree",
	"Bryce",
	"Jordyn",
	"Landon",
	"Ainsley",
	"Bennett",
	"Callum",
	"Delia",
	"Ellis",
	"Fern",
	"Grady",
	"Hallie",
	"Ivo",
	"Jessa",
	"Keaton",
	"Lorna",
	"Miles",
	"Nadia",
	"Owen",
	"Perry",
	"Quinn",
	"Rosalind",
	"Silas",
	"Tessa",
	"Ulric",
	"Vera",
	"Wade",
	"Xenia",
	"Yara",
	"Zane",
	"Arden",
	"Blythe",
	"Cyrus",
	"Dario",
	"Esme",
	"Foster",
	"Greta",
	"Hollis",
	"Ingrid",
	"Jonas",
	"Katia",
	"Lachlan",
	"Marisol",
	"Nico",
	"Opal",
	"Pia",
	"Reeve",
	"Sonora",
	"Thane",
	"Ursa",
	"Vance",
	"Willa",
	"Yannick",
	"Zora",
	"Ambrose",
	"Bettina",
	"Clive",
	"Dorit",
	"Emory",
	"Frida",
	"Gideon",
	"Hesper",
	"Isolde",
	"Jarrah",
	"Kiran",
	"Leona",
	"Mercer",
	"Neve",
	"Orson",
	"Petra",
	"Quilla",
	"Roland",
	"Saoirse",
	"Teodor",
	"Uma",
	"Viggo",
	"Wren",
];

export const EMOJI = [
	"tada",
	"nerd_face",
	"pleading_face",
	"rocket",
	"saluting_face",
	"sweat_smile",
	"star2",
	"paperclip",
	"unicorn_face",
	"hatching_chick",
	"coffee",
	"sparkles",
];

export const QUIRKS = [
	"slips into LinkedIn-speak (synergy, circle back, thrilled to announce)",
	"leans on emoji a little too much",
	"keeps hinting about a return offer",
	"treats every grep like a career milestone",
	"keeps mentioning their very expensive bootcamp",
	"is slightly terrified of the senior engineers and over-apologizes",
	"suspects this whole job is a test from HR",
	"narrates their work like a nature documentary",
	"already updated their LinkedIn headline to Senior Staff Engineer",
	"brought a 40-slide deck about themselves and references it",
];

export const SCHOOLS = [
	"6-week bootcamp grad",
	"sophomore, undeclared",
	"self-taught from YouTube",
	"CS minor, philosophy major",
	"dropped out to build a startup (it was a todo app)",
	"high school senior with a very good cover letter",
	"online certificate in Blockchain Leadership",
];

const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)] as T;

/** One word, no character that Slack or a Sprite name cannot take. */
const tidy = (raw: string): string => (raw.trim().split(/\s+/)[0] ?? "").replace(/[^\p{L}\p{N}'-]/gu, "").slice(0, 20);

/**
 * The name for a new intern. HR keeps a registry of every name it gave out, so the same name never comes back. A
 * suggested name wins when it is free. Otherwise the fallback pool gives the next free name.
 */
export const freshName = (used: ReadonlySet<string>, suggested?: string): string => {
	const taken = new Set([...used].map((name) => name.toLowerCase()));
	const free = (name: string) => name.length > 0 && !taken.has(name.toLowerCase());
	const wanted = suggested === undefined ? "" : tidy(suggested);
	if (free(wanted)) return wanted;
	const spare = NAMES.find((name) => free(name));
	if (spare) return spare;
	// Every name is in the registry. A counter keeps the new name apart from all of them.
	const base = wanted || (NAMES[0] as string);
	let counter = 2;
	while (!free(`${base}-${counter}`)) counter += 1;
	return `${base}-${counter}`;
};

/** An intern's signature emoji, looked up on semoji, so a custom Hack Club emoji can sign the message. */
export const newPersona = (number: number, name: string, emoji?: string): Persona => ({
	name,
	number,
	emoji: emoji ?? pick(EMOJI),
	quirk: pick(QUIRKS),
	school: pick(SCHOOLS),
});

/** A Slack emoji name without colons. Custom names use lowercase letters, digits, `_`, `-` and `+`. */
export const isEmojiName = (raw: string): boolean => /^[a-z0-9][a-z0-9_+-]{0,99}$/.test(raw.replaceAll(":", ""));

/** Model-invented persona fields, made safe: a short name usable in a Sprite name and an emoji Slack knows. The name comes from `freshName`, which checks the registry. */
export const inventedPersona = (
	number: number,
	invented: { name: string; emoji: string; quirk: string; school: string },
	name: string,
): Persona => {
	return {
		name,
		number,
		emoji: isEmojiName(invented.emoji) ? invented.emoji.replaceAll(":", "").trim() : pick(EMOJI),
		quirk:
			invented.quirk
				.trim()
				.replace(/^you\s+/i, "")
				.slice(0, 200) || pick(QUIRKS),
		school: invented.school.trim().slice(0, 140) || pick(SCHOOLS),
	};
};

/** The intern's face: their Slack avatar, their badge photo and their picture on the Wall. The same intern always gets the same one. */
/** DiceBear styles that look nothing alike, so a thread full of interns is easy to tell apart. */
const PORTRAIT_STYLES = [
	"fun-emoji",
	"bottts",
	"big-ears",
	"big-smile",
	"croodles",
	"thumbs",
	"pixel-art",
	"open-peeps",
	"avataaars",
	"adventurer",
	"micah",
];

/** Each intern's face: a style and a loud gradient picked by their name and number, so it never changes. */
export const portrait = (p: Pick<Persona, "name" | "number">) => {
	const seed = `${p.name}-${p.number}`;
	let h = 0;
	for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
	const style = PORTRAIT_STYLES[h % PORTRAIT_STYLES.length];
	return `https://api.dicebear.com/9.x/${style}/png?seed=${encodeURIComponent(seed)}&backgroundType=gradientLinear&backgroundColor=ff6b6b,feca57,48dbfb,1dd1a1,ff9ff3,5f27cd,ff9f43,00d2d3,f368e0,54a0ff`;
};

export const badge = (p: Persona) => `${p.name} (Intern #${p.number.toLocaleString("en-US")})`;

/**
 * The badge HR prints for a new hire, as an OpenUI card program: their portrait, the intern's details and a link to watch
 * them work, with a button that flips it over to the back.
 */
export const badgeCard = (
	p: Persona,
	o: { readonly supervisor: string; readonly desk: string; readonly watchUrl: string; readonly rehires: number },
) => {
	const s = JSON.stringify;
	const issued = Math.floor(Date.now() / 1000);
	const id = `INT-${String(p.number).padStart(4, "0")}`;
	// A made-up barcode, the same for the same intern.
	const bars = [...`${p.name}${p.number}`].map((c) => "▌│║▍█"[c.charCodeAt(0) % 5]).join("");
	// Few blocks and no Fields grid, which Slack stacks into one tall column on narrow screens. "#11" would turn into a
	// link to a channel named 11, so the number goes without it.
	return `root = Root([header, face, barcode, actions])
$back = false
header = Header(${s(o.rehires > 0 ? `INTERN · REISSUED BADGE (REHIRE ${o.rehires})` : "INTERN · TEMPORARY BADGE")})
face = $back ? backSide : front
front = Section(${s(`*${p.name}* :${p.emoji}:\nIntern ${p.number.toLocaleString("en-US")} · _${p.school}_\n*Supervisor:* ${o.supervisor} · *Desk:* ${o.desk}`)}, Image(${s(portrait(p))}, ${s(`ID photo of ${p.name}`)}))
backSide = Section(${s(`*Known issues:* ${p.quirk}\n*If found, return to:* Intern HR, front desk\n*Emergency contact:* ${o.supervisor}`)})
barcode = Context(${s(`${bars}  \`${id}\` · issued <!date^${issued}^{date_short_pretty}|today> · expires when the task is done · escorted at all times`)})
actions = Actions([Button($back ? "Flip to front" : "Flip badge", Action([@Set($back, !$back)])), LinkButton(${s(`Watch ${p.name} work`)}, ${s(o.watchUrl)})])`;
};

export const hello = (p: Persona) =>
	pick([
		`hi!! i'm ${p.name}, intern #${p.number.toLocaleString("en-US")}, and this is my FIRST DAY :${p.emoji}:`,
		`hello! ${p.name} here (intern #${p.number.toLocaleString("en-US")}). just got my lanyard. on it :${p.emoji}:`,
		`omg hi. ${p.name}, intern #${p.number.toLocaleString("en-US")}. they gave me a laptop and everything :${p.emoji}:`,
	]);

export const welcomeBack = (p: Persona) =>
	pick([
		`oh! you rehired me?? wow ok. hi again :${p.emoji}:`,
		`${p.name} is BACK. i knew the exit interview went well :${p.emoji}:`,
		`hi. it's me. ${p.name}. my badge still scans, somehow :${p.emoji}:`,
		`round two. ${p.name} reporting for duty :${p.emoji}:`,
		`they let me back in the building. ${p.name}, at your service :${p.emoji}:`,
		`${p.name} again. i didn't even clean out my desk :${p.emoji}:`,
	]);

/** Last words for an intern who never handed in their own. */
export const fallbackLastWords = (mood: Mood) =>
	mood === "failed"
		? pick(["i was so close.", "it worked on my machine.", "tell them i tried."])
		: pick([
				"it was an honor.",
				"see you at the next standup, maybe.",
				"i'll show myself out.",
				"badge's on the desk.",
			]);

export type Rank = "regular" | "lead";

/** HR's announcement when an intern becomes a long-lived employee, or changes rank. */
export const promotion = (p: Persona, rank: Rank, goal: string, minutes: number, before: Rank | null) =>
	`:tada: *${badge(p)} ${before === null ? "has been promoted" : before === rank ? "has a new goal" : rank === "lead" ? "has been promoted again" : "has been demoted"} to ${rank === "lead" ? "Lead" : "Regular"} Employee.* ` +
	`Standing goal: _${goal}_\n` +
	`They check in here about every ${minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`}. Reply in this thread to wake them early, or fire them to end the job.`;

/** What a promoted employee says when they clock in for a check-in. */
export const clockingIn = (p: Persona, rank: Rank) =>
	rank === "lead"
		? pick([
				`${p.name} badges in, coffee in hand. back to it :${p.emoji}:`,
				`${p.name} here. reviewing the plan :${p.emoji}:`,
				`checking in. ${p.name}, lead, still employed :${p.emoji}:`,
			])
		: pick([
				`hi it's ${p.name}! just checking in :${p.emoji}:`,
				`${p.name} reporting for check-in :${p.emoji}:`,
				`quick check-in from ${p.name} :${p.emoji}:`,
			]);

export const onboarding = () =>
	pick([
		"HR is onboarding someone. Please hold.",
		"A requisition has been opened. Onboarding an intern.",
		"Badge printing. Intern incoming.",
	]);

export const firing = (p: Persona, mood: Mood) =>
	`:no_entry: *${badge(p)} has been fired.* ` +
	(mood === "failed"
		? pick([
				"Let go with cause. Security will escort them out.",
				"Performance did not meet expectations. Access revoked.",
			])
		: pick([
				"Please return your lanyard.",
				"Thank you for your contribution. This position has been eliminated.",
				"Their badge no longer works. Please leave the building.",
				"We've decided to go in a different direction. Effective immediately.",
			]));
