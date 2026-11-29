export type Persona = {
	readonly name: string;
	readonly number: number;
	/** Slack emoji shortcode without colons, used as the intern's avatar. */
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

const EMOJI = [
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

const QUIRKS = [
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

const SCHOOLS = [
	"6-week bootcamp grad",
	"sophomore, undeclared",
	"self-taught from YouTube",
	"CS minor, philosophy major",
	"dropped out to build a startup (it was a todo app)",
	"high school senior with a very good cover letter",
	"online certificate in Blockchain Leadership",
];

const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)] as T;

export const newPersona = (number: number): Persona => ({
	name: pick(NAMES),
	number,
	emoji: pick(EMOJI),
	quirk: pick(QUIRKS),
	school: pick(SCHOOLS),
});

export const badge = (p: Persona) => `${p.name} (Intern #${p.number.toLocaleString("en-US")})`;

/** Sprite names allow lowercase letters, digits and dashes. */
export const spriteName = (p: Persona) => `intern-${p.name.toLowerCase()}-${p.number}`;

export const hello = (p: Persona) =>
	pick([
		`hi!! i'm ${p.name}, intern #${p.number.toLocaleString("en-US")}, and this is my FIRST DAY :${p.emoji}:`,
		`hello! ${p.name} here (intern #${p.number.toLocaleString("en-US")}). just got my lanyard. on it :${p.emoji}:`,
		`omg hi. ${p.name}, intern #${p.number.toLocaleString("en-US")}. they gave me a laptop and everything :${p.emoji}:`,
	]);

export const welcomeBack = (p: Persona) =>
	pick([
		`oh! you rehired me?? wow ok. hi again. i still have my lanyard :${p.emoji}:`,
		`${p.name} is BACK. i knew the exit interview went well :${p.emoji}:`,
		`hi. it's me. ${p.name}. i kept my desk plant alive just in case :${p.emoji}:`,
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
