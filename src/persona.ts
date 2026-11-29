export type Persona = {
	readonly name: string;
	readonly number: number;
	/** Slack emoji shortcode without colons, the intern's signature emoji in what they say. */
	readonly emoji: string;
	readonly quirk: string;
	readonly school: string;
};

export type Mood = "smug" | "fine" | "panicking" | "failed";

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
];

/**
 * The pieces a made-up name comes from: one start, one vowel group and one ending. Together they give thousands of
 * names in the style of NAMES, so a busy office never runs out.
 */
const NAME_STARTS = [
	"b",
	"br",
	"c",
	"ch",
	"d",
	"f",
	"g",
	"h",
	"j",
	"k",
	"l",
	"m",
	"n",
	"p",
	"r",
	"s",
	"sh",
	"t",
	"tr",
	"v",
	"w",
];
const NAME_VOWELS = ["a", "e", "i", "o", "u", "ay", "ee", "ie", "y"];
/** Each ending starts with a consonant, so the name never gets a gap of vowels ("Reeer"). */
const NAME_ENDS = [
	"den",
	"lee",
	"son",
	"lyn",
	"don",
	"ton",
	"ley",
	"rick",
	"well",
	"ford",
	"mer",
	"nis",
	"dell",
	"bel",
	"ven",
	"dric",
	"sey",
	"trick",
	"son",
	"dith",
];

const madeUpName = () => {
	const name = pick(NAME_STARTS) + pick(NAME_VOWELS) + pick(NAME_ENDS);
	return name.charAt(0).toUpperCase() + name.slice(1);
};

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

/**
 * A name no intern has had before. `used` holds every name HR has ever given out, lowercased, and a name stays on that
 * list forever, so a fired intern's name never goes to someone new.
 *
 * The first choice is `preferred`, the name the model invented. If it is taken, HR makes up a new name, then falls back
 * to the plain list, then adds the intern number, which is never given out twice.
 */
export const freshName = (preferred: string, used: ReadonlySet<string>, number: number): string => {
	const free = (name: string) => name !== "" && !used.has(name.toLowerCase());
	if (free(preferred)) return preferred;
	for (let attempt = 0; attempt < 200; attempt++) {
		const madeUp = madeUpName();
		if (free(madeUp)) return madeUp;
	}
	const spare = NAMES.filter(free);
	if (spare.length > 0) return pick(spare);
	// Every name above is gone. The intern number is unique, so a name built on it is unique too.
	let suffix = number;
	while (!free(`${pick(NAMES)}${suffix}`)) suffix++;
	return `${pick(NAMES)}${suffix}`;
};

export const newPersona = (number: number): Persona => ({
	name: pick(NAMES),
	number,
	emoji: pick(EMOJI),
	quirk: pick(QUIRKS),
	school: pick(SCHOOLS),
});

/** Model-invented persona fields, made safe: a short name usable in a Sprite name and an emoji Slack knows. */
export const inventedPersona = (
	number: number,
	invented: { name: string; emoji: string; quirk: string; school: string },
): Persona => {
	const name = invented.name
		.trim()
		.split(/\s+/)[0]
		?.replace(/[^\p{L}\p{N}'-]/gu, "")
		.slice(0, 20);
	return {
		name: name || pick(NAMES),
		number,
		emoji: EMOJI.includes(invented.emoji.replaceAll(":", "")) ? invented.emoji.replaceAll(":", "") : pick(EMOJI),
		quirk:
			invented.quirk
				.trim()
				.replace(/^you\s+/i, "")
				.slice(0, 200) || pick(QUIRKS),
		school: invented.school.trim().slice(0, 140) || pick(SCHOOLS),
	};
};

/** The intern's face: their Slack avatar, their badge photo and their picture on the Wall. The same intern always gets the same one. */
export const portrait = (p: Pick<Persona, "name" | "number">) =>
	`https://api.dicebear.com/9.x/notionists/png?seed=${encodeURIComponent(`${p.name}-${p.number}`)}&backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf`;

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
