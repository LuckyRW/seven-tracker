/**
 * 7K tracker: 7K has no sim API, so maps are measured from real plays.
 *
 * Every 7K play is recorded off the game's socket, from the server's own
 * messages (`shared/play.ts`):
 * - `play:start` names the play's map, rate, mods and ruleset, and how tired
 *   (`fatigue`) and how warmed up (`warmupBar`) the character starts it;
 * - `play:result` says whether it failed, and per skill the XP gained and the
 *   level before the play (`gains[].fromLevel`).
 * The game keeps no failed play locally, so this record is the only one of
 * them.
 *
 * Base XP undoes the server's `applyXpRules` (`server/rulesets/mania/xpRules.ts`):
 * mindblock, fatigue, medals, genetics and mods, and the skill's own multiplier
 * from upgrades, overdrive and prestige (`skillXPMultiplier`). Left in: the
 * accuracy bonus for a first X, and LN genes' bonus on LN maps.
 *
 * Constants are copied from the game's source (Nov 8 2026): the add-on is built
 * against oss!idle 1.3, which has no 7K.
 */

import { beatmapStore, gameDb, type CharacterRow } from '@oss-idle/addon-sdk';
import cubic_bezier from '@oss-idle/shared/math/cubic_bezier';
import lerp from '@oss-idle/shared/math/lerp';
import { modsKey, parseMods, type Mod } from '@oss-idle/shared/mods';
import { playLevelOf } from '@oss-idle/shared/xp';

export const RULESET_7K = 'mania7k';
export const SKILLS_7K = ['accuracy', 'speed', 'stamina', 'jacks', 'independence', 'ln', 'technical', 'focus', 'sv', 'memory'] as const;
const PHYSICAL = new Set<string>(['speed', 'stamina', 'jacks', 'ln']);
const MINDBLOCK = new Set<string>(SKILLS_7K.filter(s => !PHYSICAL.has(s) && s !== 'memory'));

// ---- the server's multipliers ----

/** `upgrades.ts` */
const overdriveMultiplier = (overdrive: number) => Math.max(1, Math.min(overdrive, 2.5 * overdrive ** Math.log10(2)));
const skillXPMultiplier = (upgrades: number, overdrive: number, prestige: number) =>
	(1 + 0.1 * upgrades * overdriveMultiplier(overdrive)) * 1.1 ** prestige;

/** `mindblock.ts`: a map's plays among the character's last 50 in 24 hours. */
const BLOCK_CB = cubic_bezier(.6, 0, .6, 1);
/** The game's low-level XP boost (4K bots/character.ts xpFactorForLevel): up to x3 at XP level 0, gone at 40. */
const LEVEL_CB = cubic_bezier(0, .8, .4, 1);
export const lowLevelBoost = (xpLevel: number): number => 1 + (1 - LEVEL_CB(Math.min(1, Math.max(0, xpLevel / 40)))) * 2;

const norm = (n: number, [lo, hi]: [number, number]) => Math.min(1, Math.max(0, (Math.min(hi, Math.max(lo, n)) - lo) / (hi - lo)));
const tr = (n: number, range: [number, number], [a, b]: [number, number]) => a + norm(n, range) * (b - a);
type Band = (level: number) => [number, number];
/** The game's accuracy bands (4K bots/character.ts *ScoreFactor), by the 4K skill each 7K skill mostly earns through. */
const BANDS: Record<string, Band> = {
	general: l => [tr(l, [0, 100], [0.7, 0.95]), tr(l, [0, 100], [0.9, 1.05])],
	hardAcc: l => [tr(l, [0, 60], [0.7, 0.93]), tr(l, [40, 100], [0.98, 1.02])],
	acc: l => [tr(l, [0, 50], [0.7, 0.95]), tr(l, [30, 100], [1, 1.05])],
	highAcc: l => [tr(l, [0, 75], [0.7, 0.995]), tr(l, [50, 100], [1, 1.005])],
	speed: l => [tr(l, [10, 100], [0.7, 0.9]), tr(l, [10, 100], [1, 0.96])],
};
const BAND_OF: Record<string, Band> = {
	accuracy: BANDS.highAcc, technical: BANDS.general, ln: BANDS.acc, focus: BANDS.acc,
	sv: BANDS.hardAcc, memory: BANDS.hardAcc,
};
/** The game's accuracy factor for a skill at an XP level: 0 to 1.5 across the level's accuracy band. */
export const scoreFactor = (skill: string, level: number, accuracy: number): number =>
	tr(accuracy, (BAND_OF[skill] ?? BANDS.speed)(level), [0, 1.5]);
/**
 * What the game's level-based XP factors (the low-level boost, the accuracy band) gave a skill at its
 * XP level, against what they give at its play level: base XP is counted as if the two were one, so a
 * skill just prestiged is not worth more than it was.
 */
export const levelScale = (skill: string, xpLevel: number, playLevel: number, accuracy: number | undefined): number => {
	let scale = lowLevelBoost(xpLevel) / lowLevelBoost(playLevel);
	if (accuracy !== undefined) {
		const at = scoreFactor(skill, xpLevel, accuracy);
		const play = scoreFactor(skill, playLevel, accuracy);
		if (at > 0.01 && play > 0.01) scale *= at / play;
	}
	return scale;
};
/**
 * Each skill's XP level before a play: its own, kept since v0.22.0; an older play's Upgrades-screen
 * levels; else the nearest play's that has them, within 6 hours; else, for a play of the last day,
 * today's less the levels gained since. Undefined when none does.
 */
const xpLevelsOf = (attempt: Attempt, all: readonly Attempt[]): Record<string, number> | undefined => {
	const own = (a: Attempt) => a.xpLevels ?? (a.levelKind === 'upgrades' && Object.keys(a.levels).length ? a.levels : undefined);
	const mine = own(attempt);
	if (mine) return mine;
	let best: Attempt | undefined;
	for (const a of all) {
		if (a.characterId !== attempt.characterId || !own(a) || Math.abs(a.startedAt - attempt.startedAt) > 6 * 3600_000) continue;
		if (!best || Math.abs(a.startedAt - attempt.startedAt) < Math.abs(best.startedAt - attempt.startedAt)) best = a;
	}
	if (best) return own(best);
	// none near: today's XP levels, less the play levels gained since (within a day; upgrades bought
	// since make it read a little low)
	const now = latestProgress.get(attempt.characterId);
	if (!now?.xpLevels || attempt.levelKind === 'upgrades' || Date.now() - attempt.startedAt > 24 * 3600_000) return undefined;
	const estimate: Record<string, number> = {};
	for (const [skill, xp] of Object.entries(now.xpLevels)) {
		const then = attempt.levels[skill];
		if (then === undefined || now.levels[skill] === undefined) continue;
		estimate[skill] = Math.max(0, xp - Math.max(0, now.levels[skill] - then));
	}
	return Object.keys(estimate).length ? estimate : undefined;
};
const mindblockFactor = (recentPlays: number) => lerp(1, 0.25, BLOCK_CB(Math.min(1, recentPlays / 25)));
const RECENT_LIMIT = 50;
const RECENT_MS = 24 * 3600 * 1000;

/** `fatigue.ts` */
const fatigueXp = (level: number) => lerp(1, 0.05, level);

/** `mods.ts` and `7k/modXp.ts`: NF and other unranked mods earn nothing, EZ half, HR ×1.1 accuracy. */
const UNRANKED: Mod[] = ['NF', 'AT' as Mod];
const modXp = (mods: readonly Mod[], skill: string) => {
	if (mods.some(m => UNRANKED.includes(m))) return 0;
	return (mods.includes('EZ') ? 0.5 : 1) * (skill === 'accuracy' && mods.includes('HR') ? 1.1 : 1);
};

/** `7k/genes.ts`: the ring, each tree's XP gene, and which skill each gene is on. */
const RING = ['accuracy', 'ln', 'independence', 'speed', 'stamina', 'jacks', 'technical', 'sv', 'memory', 'focus'];
const TREES: Record<string, { xp: string; genes: string[] }> = {
	accuracy: { xp: 'talented', genes: ['talented', 'perfectPitch', 'calibrated', 'cleanStart', 'perfectStart', 'marvelousStart', 'learner', 'busyHands', 'outerFingers', 'chordCohesion'] },
	ln: { xp: 'tailChaser', genes: ['tailChaser', 'holdout', 'lnSpecialist', 'lightTouch', 'shieldBreaker', 'patience', 'letGoTogether', 'cleanLift', 'lnFlow', 'holdOn'] },
	independence: { xp: 'ambidextrous', genes: ['ambidextrous', 'twoMinds', 'splitFocus', 'handsApart', 'fullHands', 'looseFingers', 'firmGrip', 'inversePress', 'composure', 'safeFumble', 'regroup'] },
	speed: { xp: 'adrenaline', genes: ['adrenaline', 'rush', 'quickFingers', 'cleanStreams', 'pacing', 'secondHand', 'ceiling', 'topSpeed', 'comfortZone', 'rollingHands', 'chordPress'] },
	stamina: { xp: 'marathoner', genes: ['marathoner', 'longHaul', 'slowBurn', 'secondBreath', 'chordEndurance', 'deepLungs', 'restStops', 'lowGear', 'ironWrists', 'longSets', 'wellRested', 'quickWarmup', 'stayWarm'] },
	jacks: { xp: 'hammer', genes: ['hammer', 'anvil', 'anchor', 'bounce', 'freshFingers', 'shortRest', 'jackCeiling', 'easyJacks', 'chordjack', 'pump', 'trainedFingers', 'strongMiddle'] },
	technical: { xp: 'sightReader', genes: ['sightReader', 'secondGlance', 'patternSense', 'steadyEyes', 'rhythmSense', 'offBeat', 'twoRhythms', 'shapeReading', 'trillHands', 'settleIn', 'familiarShapes', 'graceNotes'] },
	sv: { xp: 'waveRider', genes: ['waveRider', 'undertow', 'speedReader', 'brake', 'lateLook', 'dejaVu', 'looseMatch', 'oldNews', 'shakeItOff', 'softLanding', 'svSurfer'] },
	memory: { xp: 'thoroughLearner', genes: ['thoroughLearner', 'prodigy', 'beatmapStudy', 'learnFromFailure', 'educatedGuess', 'mapperAdvantage', 'longMemory', 'personalFavorites', 'muscleMemory', 'accurateMemory'] },
	focus: { xp: 'deepFocus', genes: ['deepFocus', 'inTheZone', 'steady', 'smallChokes', 'cleanReleases', 'unshakeable', 'thickSkin', 'flowState', 'clutch', 'attentionSpan', 'slowFade', 'steadyHands', 'anchored', 'secondWind', 'freshStart'] },
};

type Genetics = { picks?: { skill: string }[]; genes?: Record<string, number>; genetic?: string };

/** `genetics.ts` `geneticsXpMultiplier`: the picks' strength, the XP gene at it, and +5% a tier held. */
export const geneticsMultipliers = (json: string): Record<string, number> => {
	let g: Genetics = {};
	try { g = json ? JSON.parse(json) as Genetics : {}; } catch { /* none */ }
	const picked = g.picks?.map(p => p.skill) ?? (g.genetic ? [g.genetic] : []);
	const genes = g.genes ?? {};
	const strength = (skill: string) => {
		const at = RING.indexOf(skill), n = RING.length;
		return picked.reduce((sum, p) => sum + (p === skill ? 1 : p === RING[(at + 1) % n] || p === RING[(at + n - 1) % n] ? 0.5 : 0), 0);
	};
	return Object.fromEntries(Object.entries(TREES).map(([skill, tree]) => {
		const power = strength(skill);
		const tiers = tree.genes.reduce((sum, id) => sum + (genes[id] ?? 0), 0);
		return [skill, 1 + 0.1 * power + 0.05 * (genes[tree.xp] ?? 0) * power + 0.05 * tiers];
	}));
};

// ---- genes over time ----

/** The genes' XP multipliers as they were from `at` on: saved on every progress read that changed them, or by hand. */
export type GeneSave = { at: number; characterId: number; genetics: Record<string, number> };
const GENES_KEY = 'oss-idle-sim:7k-genes';
const GENES_OFF_KEY = 'oss-idle-sim:7k-genes-off';
let geneCache: GeneSave[] | undefined;
export const geneSaves = (): GeneSave[] => {
	if (geneCache) return geneCache;
	try { geneCache = JSON.parse(localStorage.getItem(GENES_KEY) ?? '[]') as GeneSave[]; } catch { geneCache = []; }
	return geneCache;
};
const sameGenes = (a: Record<string, number>, b: Record<string, number>) =>
	Object.keys({ ...a, ...b }).every(k => Math.abs((a[k] ?? 1) - (b[k] ?? 1)) < 1e-9);
/** Keeps `genetics` as this character's genes from `at` on; nothing when they are what was saved last. */
export const saveGenes = (characterId: number, genetics: Record<string, number>, at = Date.now()): boolean => {
	const list = geneSaves().filter(g => g.characterId === characterId);
	const last = list.at(-1);
	if (last && sameGenes(last.genetics, genetics)) return false;
	geneCache = [...geneSaves(), { at, characterId, genetics: { ...genetics } }];
	try { localStorage.setItem(GENES_KEY, JSON.stringify(geneCache)); } catch { /* kept for this session only */ }
	return true;
};
/** Whether base XP keeps the genes' multiplier in (the default) or takes it out like the upgrades. */
export const genesCounted = (): boolean => {
	try { return localStorage.getItem(GENES_OFF_KEY) !== '1'; } catch { return true; }
};
export const setGenesCounted = (on: boolean) => {
	try { if (on) localStorage.removeItem(GENES_OFF_KEY); else localStorage.setItem(GENES_OFF_KEY, '1'); } catch { /* none */ }
};
/** The genes a play was played with: its own when it kept any, else the save in effect when it started. */
export const geneticsAt = (attempt: Pick<Attempt, 'genetics' | 'characterId' | 'startedAt'>): Record<string, number> => {
	const own = attempt.genetics ?? {};
	if (Object.values(own).some(v => Math.abs(v - 1) > 1e-9)) return own;
	const before = geneSaves().filter(g => g.characterId === attempt.characterId && g.at <= attempt.startedAt).at(-1);
	return before?.genetics ?? own;
};

// ---- the character ----

export type Progress7k = {
	levels: Record<string, number>;
	own: Record<string, number>;
	genetics: Record<string, number>;
	speedUpgrades: number;
	levelSum: number;
	/** each skill's XP level now (the Upgrades screen's) */
	xpLevels?: Record<string, number>;
};

type Row = Record<string, number | string>;
/** The 7K characters the server has sent (`character` on the game's socket: on connecting, and
 *  whenever it changes), kept per characterId so switching characters never mixes their stats. */
const SENT_KEY = 'seven-tracker:character';
const SENT_MAP_KEY = 'seven-tracker:characters';
type SentSkill = { level: number; xp: number; upgrades: number; overdrive: number; prestige: number; lifetimeXp?: number };
export type SentCharacter = { id: number; name?: string; generation?: number; skills: Record<string, SentSkill>; genetics?: unknown; at: number };

const readSentMap = (): Record<string, SentCharacter> => {
	let map: Record<string, SentCharacter> = {};
	try { map = JSON.parse(localStorage.getItem(SENT_MAP_KEY) ?? '{}') as Record<string, SentCharacter>; } catch { map = {}; }
	// migrate the single-character cache from earlier versions
	try {
		const legacy = JSON.parse(localStorage.getItem(SENT_KEY) ?? 'null') as SentCharacter | null;
		if (legacy?.id && !map[String(legacy.id)]) map[String(legacy.id)] = legacy;
	} catch { /* none */ }
	return map;
};

/** Every 7K character the server has sent over the socket. */
export const sentCharacters = (): SentCharacter[] => Object.values(readSentMap());

/** The character the server last sent in 7K: whose a 7K play is, whichever character the game has selected. */
export const sevenCharacterId = (): number | undefined => {
	try {
		const last = JSON.parse(localStorage.getItem(SENT_KEY) ?? 'null') as { id?: number } | null;
		if (last?.id) return last.id;
	} catch { /* none */ }
	const latest = sentCharacters().sort((a, b) => b.at - a.at)[0];
	return latest?.id;
};

/** Keep a `character` message's character when it is in 7K. */
export const noteCharacter = (dto: { id?: number; name?: string; generation?: number; ruleset?: string; skills?: Record<string, SentSkill>; genetics?: unknown } | undefined): boolean => {
	if (!dto || dto.ruleset !== RULESET_7K || !dto.id || !dto.skills) return false;
	const entry: SentCharacter = { id: dto.id, name: dto.name, generation: dto.generation, skills: dto.skills, genetics: dto.genetics, at: Date.now() };
	const map = readSentMap();
	map[String(dto.id)] = entry;
	try {
		localStorage.setItem(SENT_MAP_KEY, JSON.stringify(map));
		localStorage.setItem(SENT_KEY, JSON.stringify(entry));
	} catch { return false; }
	return true;
};

/** The sent character as the table's columns, strictly for `characterId`. */
const sentRow = (characterId: number): Row | undefined => {
	const sent = readSentMap()[String(characterId)];
	if (!sent) return undefined;
	const row: Row = { characterId, geneticsJson: sent.genetics ? JSON.stringify(sent.genetics) : '' };
	for (const [skill, p] of Object.entries(sent.skills)) {
		row[skill] = p.level; row[`${skill}XP`] = p.xp; row[`${skill}Upgrades`] = p.upgrades;
		row[`${skill}Overdrive`] = p.overdrive; row[`${skill}Prestige`] = p.prestige; row[`${skill}LifetimeXp`] = p.lifetimeXp ?? 0;
	}
	return row;
};

/** The game's API: production's, or the beta's own origin on the beta test server. */
const API_BASE = (() => {
	try { if (/^pbe\./.test(location.hostname)) return location.origin; } catch { /* no location */ }
	return 'https://api.oss.idle.rhythmgamers.net';
})();
const SERVER_FRESH_MS = 10_000;
const servedByChar = new Map<number, { at: number; row: Row | undefined }>();

/** The signed-in character's 7K id from the add-on API's `/me`, when available. */
export const serverCharacterId = async (): Promise<number | undefined> => {
	try {
		const api = (globalThis as { ossIdle?: { api?: { me?: (o?: { ruleset?: string }) => Promise<unknown> } } }).ossIdle?.api;
		const me = await api?.me?.({ ruleset: RULESET_7K }) as { character_id?: number } | undefined;
		const id = Number(me?.character_id);
		return id > 0 ? id : undefined;
	} catch {
		return undefined;
	}
};

/**
 * A character's 7K progress as the server has it, from the public `GET /v1/characters/:id?ruleset=mania7k`
 * (level, XP, lifetime XP, upgrades, overdrive and prestige per skill). Undefined for local guest
 * characters (`characterId <= 0`), offline, or for a character reborn into 4K only.
 */
const serverRow = async (characterId: number): Promise<Row | undefined> => {
	if (!(characterId > 0)) return undefined;
	const cached = servedByChar.get(characterId);
	if (cached && Date.now() - cached.at < SERVER_FRESH_MS) return cached.row;
	let row: Row | undefined;
	try {
		const res = await fetch(`${API_BASE}/v1/characters/${characterId}?ruleset=${RULESET_7K}`);
		const json = res.ok ? await res.json() as Row & { rulesetLock?: string } : undefined;
		if (json && (!json.rulesetLock || json.rulesetLock === RULESET_7K)) {
			// the server names a skill's level and XP `jacksLevel` / `jacksXp`; the tables, `jacks` / `jacksXP`
			row = { characterId, geneticsJson: '' };
			for (const [k, v] of Object.entries(json)) {
				if (k.endsWith('Level') && k !== 'overallLevel') row[k.slice(0, -5)] = v;
				else if (k.endsWith('Xp') && !k.endsWith('TotalXp') && !k.endsWith('LifetimeXp')) row[`${k.slice(0, -2)}XP`] = v;
				else if (/(Upgrades|Overdrive|Prestige|LifetimeXp)$/.test(k)) row[k] = v;
			}
			// genes are not in that answer: the ones the socket last sent for this character
			const sent = sentRow(characterId);
			if (sent?.geneticsJson) row.geneticsJson = sent.geneticsJson;
		}
	} catch (err) { console.warn(`[7K tracker] 7K progress not read from the API for character ${characterId}:`, err); }
	servedByChar.set(characterId, { at: Date.now(), row });
	return row;
};

/**
 * The character's row of `character_mania7k`. The game keys it on `characterId`, but a
 * database made by an earlier beta can lack that column ("no such column: characterId"):
 * then it is read by whichever key the table has, or as its only row.
 */
const progressRow = async (characterId: number): Promise<Row | undefined> => {
	// the server's own answer first for account characters (positive ids)
	const served = await serverRow(characterId);
	if (served) return served;
	// an account character's 7K progress is never written to the table (only a guest's is): what
	// the server last sent over the socket for this character comes next
	const sent = sentRow(characterId);
	if (sent) return sent;
	const byKey = (key: string) => gameDb.first<Row>(`SELECT * FROM character_mania7k WHERE ${key} = ?`, [characterId]);
	try { return await byKey('characterId') ?? undefined; } catch { /* no such column */ }
	try {
		const columns = (await gameDb.select<{ name: string }>('PRAGMA table_info(character_mania7k)')).map(c => c.name);
		const key = ['character_id', 'charId', 'id'].find(c => columns.includes(c));
		if (key) return await byKey(key) ?? undefined;
		const rows = await gameDb.select<Row>('SELECT * FROM character_mania7k LIMIT 2');
		return rows.length === 1 ? rows[0] : undefined;
	} catch {
		return undefined;
	}
};

/** The last 7K progress read per character: what a play whose start was missed is recorded with. */
const latestProgress = new Map<number, Progress7k>();

export const progress7k = async (characterId: number): Promise<Progress7k | undefined> => {
	const row = await progressRow(characterId);
	if (!row) return undefined;
	const num = (key: string) => Number(row[key]) || 0;
	// each skill's play level: its lifetime XP's level plus its prestige, as the game shows it. Unlike
	// the Upgrades screen's level, buying an upgrade never takes it down
	const levels = Object.fromEntries(SKILLS_7K.map(s => [s, Math.floor(playLevelOf(num(s), num(`${s}XP`), num(`${s}LifetimeXp`), num(`${s}Prestige`)))]));
	const progress: Progress7k = {
		levels,
		own: Object.fromEntries(SKILLS_7K.map(s => [s, skillXPMultiplier(num(`${s}Upgrades`), num(`${s}Overdrive`), num(`${s}Prestige`))])),
		genetics: geneticsMultipliers(String(row.geneticsJson ?? '')),
		// rates open a step per Speed upgrade and per Speed prestige (rate.ts rateUnlocks)
		speedUpgrades: num('speedUpgrades') + num('speedPrestige'),
		levelSum: Object.values(levels).reduce((a, b) => a + b, 0),
		xpLevels: Object.fromEntries(SKILLS_7K.map(s => [s, num(s)])),
	};
	latestProgress.set(characterId, progress);
	if (String(row.geneticsJson ?? '')) saveGenes(characterId, progress.genetics);
	return progress;
};

// ---- the record ----

export type Attempt = {
	token: string;
	characterId: number;
	beatmapId: number;
	rate: number;
	/** `modsKey` */
	mods: string;
	startedAt: number;
	/** 0 rested to 1 exhausted, as the server played it */
	fatigue: number;
	/** the warm-up bar at the start, 0 cold to 1 exhausted */
	bar?: number;
	/** strain minutes at its start, as the game's API had them */
	minutes?: number;
	failed: boolean;
	/** the play's accuracy, 0 to 1 (from its score); unknown for plays recorded before it was kept */
	accuracy?: number;
	/** XP given, per skill */
	gains: Record<string, number>;
	/** each skill's level before the play */
	levels: Record<string, number>;
	levelSum: number;
	/** the level total after it: its result's levels, for when the 7K progress cannot be read */
	levelSumAfter?: number;
	/** which levels these are: play levels (lifetime + prestige, never down), or the Upgrades screen's (older plays) */
	levelKind?: 'play' | 'upgrades' | 'estimated';
	/** each skill's XP level (the Upgrades screen's) before the play: what the game's low-level XP boost reads */
	xpLevels?: Record<string, number>;
	own: Record<string, number>;
	genetics: Record<string, number>;
};

const STORE_KEY = 'oss-idle-sim:7k-attempts';
const MAX_ATTEMPTS = 6000;

/** Strictly this character's recorded plays (never another character's). */
export const attemptsOf = (characterId: number): Attempt[] => {
	const own = readAttempts().filter(a => a.characterId === characterId);
	return withPlayLevels(withoutCopies(own));
};

/** Every characterId that has recorded 7K plays, with its play count and latest play timestamp. */
export const attemptCountsByCharacter = (): Map<number, { count: number; lastAt: number }> => {
	const out = new Map<number, { count: number; lastAt: number }>();
	for (const a of readAttempts()) {
		const cur = out.get(a.characterId);
		if (cur) { cur.count++; if (a.startedAt > cur.lastAt) cur.lastAt = a.startedAt; }
		else out.set(a.characterId, { count: 1, lastAt: a.startedAt });
	}
	return out;
};

/** Imported scores that are a recorded play saved again (imported before it was recorded): dropped. */
export const withoutCopies = (list: readonly Attempt[]): Attempt[] => {
	const used = new Set<Attempt>();
	const copies = new Set<Attempt>();
	for (const s of list) {
		if (!s.token.startsWith('score:')) continue;
		const live = list.find(a => !used.has(a) && !a.failed && !a.token.startsWith('score:') && a.beatmapId === s.beatmapId
			&& Math.abs(a.rate - s.rate) < 1e-9 && a.startedAt <= s.startedAt + MATCH_AFTER && s.startedAt - a.startedAt < 30 * 60_000);
		if (live) { used.add(live); copies.add(s); }
	}
	return copies.size ? list.filter(a => !copies.has(a)) : [...list];
};

/**
 * Plays saved without play levels (older ones, imported ones) take the play levels of the nearest
 * live play before them, the levels the character had when it was last seen; with none before,
 * the nearest after. Marked 'estimated'; only for reading, never saved.
 */
export const withPlayLevels = (list: readonly Attempt[]): Attempt[] => {
	const known = list.filter(a => a.levelKind === 'play').sort((a, b) => a.startedAt - b.startedAt);
	if (!known.length) return [...list];
	return list.map(a => {
		if (a.levelKind === 'play') return a;
		let from = known[0];
		for (const k of known) { if (k.startedAt <= a.startedAt) from = k; else break; }
		return { ...a, levels: { ...from.levels }, levelSum: from.levelSum, levelSumAfter: undefined, levelKind: 'estimated' };
	});
};

export const readAttempts = (): Attempt[] => {
	let all: Attempt[];
	try { all = JSON.parse(localStorage.getItem(STORE_KEY) ?? '[]') as Attempt[]; } catch { return []; }
	// a play is kept once, however many recorders saw its result (an add-on loaded twice)
	const seen = new Set<string>();
	return all.filter(a => !seen.has(a.token) && (seen.add(a.token), true));
};
const writeAttempts = (all: Attempt[]): boolean => {
	try { localStorage.setItem(STORE_KEY, JSON.stringify(all.slice(-MAX_ATTEMPTS))); return true; } catch { return false; }
};

/**
 * Plays the recorder never saw (before it was installed, or while it was not running), taken from
 * the game's own database: `score` (map, rate, mods, accuracy, when) joined to `score_xp` (XP per
 * skill). Only passes are saved there, and without the character's levels or multipliers at the
 * time: they are kept like plays whose progress could not be read (today's multipliers, levels
 * since unknown). A score is matched to a recorded play of the same map and rate that started at
 * most 30 minutes before it; the newest scores are left a while for the recorder to take first.
 * Returns how many were added.
 */
let sevenMapCache: Promise<Set<number>> | undefined;
/** Every 7K map's id, from the game's map list (asked once). */
const sevenMapIds = (): Promise<Set<number>> => (sevenMapCache ??= beatmapStore.difficulties()
	.then(list => new Set(list.filter(({ version: v }) => v.mode === 3 && v.keys === 7).map(({ version: v }) => v.id)))
	.catch(() => { sevenMapCache = undefined; return new Set<number>(); }));

/** A recorded play may carry a start a little after its score's time (its start not seen, so the end's). */
const MATCH_AFTER = 5 * 60_000;

export const importScores = async (characterId: number): Promise<number> => {
	let rows: { id: number; beatmapId: number; playedAt: number; rate: number; mods: string; accuracy: number; gains: string }[];
	try {
		await gameDb.ready();
		rows = await gameDb.select(
			`SELECT s.id AS id, s.beatmapId AS beatmapId, s.playedAt AS playedAt, s.rate AS rate, s.mods AS mods, s.accuracy AS accuracy, x.gains AS gains
			 FROM score s LEFT JOIN score_xp x ON x.scoreId = s.id WHERE s.characterId = ? ORDER BY s.playedAt`, [characterId]);
	} catch (err) { console.warn('[7K tracker] the scores could not be read:', err); return 0; }
	// a pass that gave no XP has no score_xp row, and no XP to tell its mode by: a 7K map's has 7 keys
	const sevenMaps = await sevenMapIds();
	const all = readAttempts();
	const imported = new Set(all.filter(a => a.token.startsWith('score:')).map(a => a.token));
	const used = new Set<string>();
	const live = all.filter(a => !a.failed && !a.token.startsWith('score:'));
	const fresh = Date.now() - 2 * 60_000;
	let added = 0;
	let fixed = 0;
	for (const r of rows) {
		const token = `score:${r.id}`;
		if (imported.has(token) || Number(r.playedAt) > fresh) continue;
		let gains: Record<string, number> = {};
		try { gains = JSON.parse(String(r.gains || '{}')) as Record<string, number>; } catch { continue; }
		if (!sevenMaps.has(Number(r.beatmapId)) && !Object.keys(gains).some(k => ONLY_7K.has(k) && gains[k] > 0)) continue;
		const rate = round2(Number(r.rate) || 1);
		const at = Number(r.playedAt);
		// the recorded play it is, if any: prefer one already recorded for this character, else the latest started before it
		const candidates = live.filter(a => !used.has(a.token) && a.beatmapId === Number(r.beatmapId) && round2(a.rate) === rate && a.startedAt <= at + MATCH_AFTER && at - a.startedAt < 30 * 60_000);
		const match = candidates.filter(a => a.characterId === characterId).at(-1) ?? candidates.at(-1);
		if (match) {
			used.add(match.token);
			// a play kept for whichever character was selected when it ended: the score says whose it was
			if (match.characterId !== characterId) { match.characterId = characterId; fixed++; }
			continue;
		}
		all.push({
			token, characterId, beatmapId: Number(r.beatmapId), rate, mods: modsKey(parseMods(String(r.mods ?? ''))),
			startedAt: at, fatigue: 0, failed: false, accuracy: accuracyOf(r.accuracy), gains,
			levels: {}, levelSum: 0, levelKind: 'upgrades', own: {}, genetics: {},
		});
		added++;
	}
	if (added || fixed) {
		all.sort((a, b) => a.startedAt - b.startedAt);
		writeAttempts(all);
		if (added) console.info(`[7K tracker] ${added} 7K plays taken from the game's scores`);
		if (fixed) console.info(`[7K tracker] ${fixed} 7K plays moved to character ${characterId}, whose scores they are`);
	}
	return added + fixed;
};

/** The character that owns legacy single-character localStorage keys (most recent recorded play or last sent 7K character). */
export const legacyOwnerId = (): number | undefined => {
	const latest = readAttempts().at(-1);
	return latest?.characterId ?? sevenCharacterId();
};

/** The medals' multiplier: the same on every skill, so it changes no ranking; typed in per character. */
export const MEDALS_KEY = 'oss-idle-sim:7k-medals';
const medalsKeyFor = (characterId?: number) => (characterId !== undefined ? `${MEDALS_KEY}:${characterId}` : MEDALS_KEY);
export const medals7k = (characterId?: number): number => {
	try {
		if (characterId !== undefined) {
			const own = localStorage.getItem(medalsKeyFor(characterId));
			if (own !== null) return Number(own) || 1;
			if (legacyOwnerId() !== characterId) return 1;
		}
		return Number(localStorage.getItem(MEDALS_KEY)) || 1;
	} catch { return 1; }
};
export const setMedals7k = (value: number, characterId?: number) => {
	try { localStorage.setItem(medalsKeyFor(characterId), String(value)); } catch { /* not kept */ }
};

/** The warm-up bar at a 7K play's start: every start is noted, fails and unrecorded plays
 *  included, so drift (one start's bar to the next's) is not broken by a play that was not kept. */
export type BarMark = { token: string; at: number; bar?: number; characterId: number; /** strain minutes at the start (the API's fatigue.minutes) */ minutes?: number };
const BARS_KEY = 'seven-tracker:bars';
const MAX_BARS = 6000;
export const readBars = (): BarMark[] => {
	try { return JSON.parse(localStorage.getItem(BARS_KEY) ?? '[]') as BarMark[]; } catch { return []; }
};
const noteBar = (mark: BarMark) => {
	const all = readBars();
	if (all.some(m => m.token === mark.token)) return;
	all.push(mark);
	try { localStorage.setItem(BARS_KEY, JSON.stringify(all.slice(-MAX_BARS))); } catch { /* not kept */ }
};

/** A score's accuracy as 0 to 1, whether the server gives a fraction or a percent. */
const accuracyOf = (v: unknown): number | undefined => {
	const n = Number(v);
	if (v === undefined || v === null || !Number.isFinite(n)) return undefined;
	return n > 1.5 ? n / 100 : n;
};

/** Skills only 7K has: a result gaining any of them is a 7K play's. */
const ONLY_7K = new Set(['jacks', 'independence', 'ln', 'technical', 'focus', 'sv']);

type Started = { characterId: number; beatmapId: number; rate: number; mods: string; startedAt: number; fatigue: number; bar?: number; minutes?: number; progress?: Progress7k };

/** What the recorder has seen, for the 7K tab to show. */
export const recorderStatus = {
	sockets: 0,
	/** when it last saw a play message, of any ruleset */
	lastMessage: 0,
	/** 7K plays it saw start and is waiting on */
	waiting: 0,
	recorded: 0,
	/** the last thing that stopped a play being recorded */
	problem: '',
};

/**
 * Record 7K plays off the game's socket. `characterId` names whose plays these are.
 * Returns what stops it.
 */
export const recordPlays = (
	characterId: () => number | undefined,
	onAttempt: () => void,
	/** the signed-in character's strain minutes now (the API's fatigue.minutes), when it can be asked */
	strainNow: () => Promise<number | undefined> = async () => undefined,
): (() => void) => {
	const started = new Map<string, Started>();
	const done = new Set<string>();
	const hooked = new WeakSet<WebSocket>();
	const sockets: WebSocket[] = [];
	/** every 7K map's id, to tell a fail whose start was missed */
	const sevenMaps = new Set<number>();
	void beatmapStore.difficulties()
		.then(list => { for (const { version: v } of list) if (v.mode === 3 && v.keys === 7) sevenMaps.add(v.id); })
		.catch(() => undefined);

	let lastId: number | undefined;
	/** plays seen running in the server's checkpoints, by token */
	const seen = new Map<string, { beatmapId: number; rate: number; mods: string; at: number }>();
	/**
	 * A result whose start the recorder never saw: a 7K play by its skills (7K's own names in
	 * its gains), with the map, rate and mods from its score or the server's checkpoints. How
	 * tired and warm it started is unknown, so fatigue counts as none.
	 */
	const unstarted = (token: string, result: Record<string, unknown>): Started | undefined => {
		const gains = (result.gains ?? []) as { skill: string }[];
		const score = result.score as { beatmapId?: number; rate?: number; mods?: Mod[] } | undefined;
		const state = seen.get(token);
		// a fail gives no XP and names no ruleset: a 7K play when its map, from the server's checkpoints, has 7 keys
		const sevenFail = result.failed === true && state !== undefined && sevenMaps.has(state.beatmapId);
		if (!sevenFail && !gains.some(g => ONLY_7K.has(g.skill))) return undefined;
		const beatmapId = score?.beatmapId ?? state?.beatmapId;
		const scoredBy = Number((score as { characterId?: unknown } | undefined)?.characterId);
		const id = (scoredBy > 0 || scoredBy < 0 ? scoredBy : undefined) ?? sevenCharacterId() ?? characterId() ?? lastId;
		if (!beatmapId || id === undefined) { console.warn(`[7K tracker] 7K result ${token.slice(0, 6)} not recorded: ${beatmapId ? 'no character yet' : 'its map is unknown'}`); return undefined; }
		console.info(`[7K tracker] recording a 7K play whose start was not seen: ${beatmapId}`);
		return {
			characterId: id, beatmapId, rate: round2(Number(score?.rate ?? state?.rate) || 1),
			mods: score?.mods ? modsKey(score.mods) : state?.mods ?? '', startedAt: state?.at ?? Date.now(), fatigue: 0,
			// the latest progress read for this character: its play levels, multipliers and genes
			progress: latestProgress.get(id),
		};
	};
	let stopped = false;
	const onMessage = (e: MessageEvent) => {
		if (stopped || typeof e.data !== 'string') return;
		// the character as the server has it: 7K's levels, upgrades, overdrive and genes
		if (e.data.includes('"type":"character"')) {
			try {
				const msg = JSON.parse(e.data) as { type?: string; character?: Parameters<typeof noteCharacter>[0] };
				if (msg.type === 'character' && noteCharacter(msg.character)) {
					console.info('[7K tracker] 7K character received');
					if (recorderStatus.problem.startsWith('no 7K progress')) recorderStatus.problem = '';
					onAttempt();
				}
			} catch { /* not JSON */ }
			return;
		}
		if (!e.data.includes('"play:')) return;
		let msg: { type?: string; token?: string; result?: Record<string, unknown> };
		try { msg = JSON.parse(e.data); } catch { return; }
		recorderStatus.lastMessage = Date.now();
		const r = msg.result as { status?: string; ruleset?: string; ok?: boolean; failed?: boolean } | undefined;
		if (msg.type === 'play:start' || msg.type === 'play:result') console.info(`[7K tracker] socket: ${msg.type}${r?.status ? ` ${r.status}` : ''}${r?.ruleset ? ` ${r.ruleset}` : ''}${r?.ok !== undefined ? ` ok=${r.ok}` : ''}${r?.failed !== undefined ? ` failed=${r.failed}` : ''}${msg.token ? ` token=${String(msg.token).slice(0, 6)}` : ''}`);
		if (msg.type === 'play:start' && msg.result?.status === 'ranked' && msg.result.ruleset === RULESET_7K) {
			// a joined start resumes a play (a reload, a rejoin): kept as first seen, or taken up if missed
			if (started.has(String(msg.result.token)) || done.has(String(msg.result.token))) return;
			const r = msg.result as { token: string; beatmapId: number; rate: number; mods?: Mod[]; fatigue?: number; warmupBar?: number };
			const id = sevenCharacterId() ?? characterId() ?? lastId;
			if (id === undefined) { recorderStatus.problem = 'a 7K play started before the character was known'; console.warn('[7K tracker] 7K play not recorded: no character yet'); return; }
			lastId = id;
			const at = Date.now();
			void strainNow().catch(() => undefined).then(minutes => {
				if (minutes !== undefined) play.minutes = minutes;
				if (minutes !== undefined || r.warmupBar !== undefined) noteBar({ token: r.token, at, bar: r.warmupBar, minutes, characterId: id });
			});
			const play: Started = { characterId: id, beatmapId: r.beatmapId, rate: round2(Number(r.rate) || 1), mods: modsKey(r.mods ?? []), startedAt: Date.now(), fatigue: r.fatigue ?? 0, bar: r.warmupBar };
			started.set(r.token, play);
			recorderStatus.waiting = started.size;
			void progress7k(id).then(p => {
				play.progress = p;
				if (!p) recorderStatus.problem = 'no 7K progress row (character_mania7k) for this character: levels and multipliers come from the result alone';
			});
		} else if (msg.type === 'play:state') {
			// a play the game follows or chains into without a start of its own (after a fail, a
			// reconnect, another window): what is known of it from the server's checkpoints
			const s = (msg as { state?: { phase?: string; token?: string; beatmapId?: number; rate?: number; mods?: Mod[] } }).state;
			if (s?.phase === 'active' && s.token && !seen.has(s.token) && s.beatmapId) {
				seen.set(s.token, { beatmapId: s.beatmapId, rate: Number(s.rate) || 1, mods: modsKey(s.mods ?? []), at: Date.now() });
			}
		} else if (msg.type === 'play:result' && msg.token && msg.result?.ok === true) {
			if (done.has(msg.token)) return;
			const play = started.get(msg.token) ?? unstarted(msg.token, msg.result);
			if (!play) return;
			// the score names whose play it was: another character may be selected in the game meanwhile
			const scoredBy = Number((msg.result.score as { characterId?: unknown } | undefined)?.characterId);
			if (scoredBy && scoredBy !== play.characterId) {
				console.info(`[7K tracker] 7K play kept for character ${scoredBy}, not ${play.characterId}`);
				play.characterId = scoredBy;
				// progress read at start belonged to the other character: use this character's instead (or backfill after)
				play.progress = latestProgress.get(scoredBy);
			}
			// the read at its start failed or has not come back: the last progress read for this character instead, so its
			// multipliers still come out of its XP
			const charProgress = latestProgress.get(play.characterId);
			if (!play.progress && charProgress) {
				console.warn('[7K tracker] 7K progress missing at the play start: the last one read is used');
				play.progress = charProgress;
			}
			recorderStatus.waiting = started.size - 1;
			done.add(msg.token);
			started.delete(msg.token);
			const gains = (msg.result.gains ?? []) as { skill: string; gained: number; fromLevel: number; toLevel?: number }[];
			// play levels (lifetime + prestige) from the character at the start; without it, the result's
			// own levels, which are the Upgrades screen's
			const playLevels = play.progress !== undefined;
			const levels = playLevels
				? { ...play.progress?.levels }
				: Object.fromEntries(gains.map(g => [g.skill, g.fromLevel]));
			const levelSum = Object.values(levels).reduce((a, b) => a + Number(b), 0);
			const gainedLevels = gains.reduce((sum, g) => sum + Math.max(0, (g.toLevel ?? g.fromLevel) - g.fromLevel), 0);
			const all = readAttempts();
			if (all.some(a => a.token === msg.token)) { console.info('[7K tracker] 7K play already recorded by another recorder'); return; }
			all.push({
				token: msg.token,
				...play,
				failed: msg.result.failed === true,
				accuracy: accuracyOf((msg.result.score as { accuracy?: unknown } | undefined)?.accuracy),
				gains: Object.fromEntries(gains.filter(g => g.gained > 0).map(g => [g.skill, g.gained])),
				levels,
				levelSum,
				// the result's level gains are the Upgrades screen's: added only to that kind of total
				levelSumAfter: playLevels ? undefined : levelSum + gainedLevels,
				levelKind: playLevels ? 'play' : 'upgrades',
				xpLevels: Object.fromEntries(gains.map(g => [g.skill, g.fromLevel])),
				own: play.progress?.own ?? {},
				genetics: play.progress?.genetics ?? {},
			});
			delete (all[all.length - 1] as Partial<Started>).progress;
			const kept = writeAttempts(all);
			if (!kept) { recorderStatus.problem = 'the browser refused to store more: storage is full'; console.warn('[7K tracker] 7K play not stored: localStorage full'); }
			else { recorderStatus.recorded++; recorderStatus.problem = ''; console.info(`[7K tracker] 7K play recorded: ${play.beatmapId} x${play.rate}${msg.result.failed ? ' (failed)' : ''}`); }
			onAttempt();
			// no progress at all: read it now, after the play, and count the play from there (its
			// levels a play late, but the same kind as every other row's)
			if (!playLevels) {
				const token = msg.token;
				void progress7k(play.characterId).then(p => {
					if (!p) return;
					const list = readAttempts();
					const a = list.find(x => x.token === token);
					if (!a) return;
					Object.assign(a, { levels: { ...p.levels }, levelSum: p.levelSum, levelSumAfter: undefined, levelKind: 'play', own: p.own, genetics: p.genetics });
					writeAttempts(list);
					onAttempt();
				}).catch(() => undefined);
			}
		} else if (msg.type === 'play:aborted' && msg.token) {
			started.delete(msg.token);
		}
	};

	const hook = (ws: WebSocket) => {
		if (hooked.has(ws)) return;
		hooked.add(ws);
		sockets.push(ws);
		recorderStatus.sockets++;
		console.info(`[7K tracker] listening on socket ${ws.url.replace(/\?.*/, '')}`);
		ws.addEventListener('message', onMessage);
	};
	// The game's socket is found the next time it sends; a reconnect's when it sends in turn.
	// Other add-ons wrap `send` too, and one that puts back what it found drops this wrapper:
	// it is checked every few seconds and put on again over whatever is there.
	const proto = WebSocket.prototype;
	const original = proto.send;
	let ours: WebSocket['send'] | undefined;
	const arm = () => {
		if (proto.send === ours) return;
		const under = proto.send;
		ours = function (this: WebSocket, ...args: Parameters<WebSocket['send']>) {
			hook(this);
			return under.apply(this, args);
		};
		proto.send = ours;
	};
	arm();
	const timer = setInterval(arm, 3000);
	// a socket opened from now on (a reconnect, a switch of ruleset) is hooked as it is made, so the
	// server's first messages (the character among them) are heard too
	const Original = globalThis.WebSocket;
	const Watched = function (this: unknown, ...args: ConstructorParameters<typeof WebSocket>) {
		const ws = new Original(...args);
		hook(ws);
		return ws;
	} as unknown as typeof WebSocket;
	Watched.prototype = Original.prototype;
	Object.assign(Watched, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
	globalThis.WebSocket = Watched;
	(globalThis as { sevenTracker?: unknown }).sevenTracker = recorderStatus;
	const stop = () => {
		stopped = true;
		for (const ws of sockets) ws.removeEventListener('message', onMessage);
		clearInterval(timer);
		if (proto.send === ours) proto.send = original;
		if (globalThis.WebSocket === Watched) globalThis.WebSocket = Original;
	};
	// one recorder only: a copy loaded earlier (a build pasted over another) is stopped
	const g = globalThis as { sevenTrackerStop?: () => void };
	try { g.sevenTrackerStop?.(); } catch { /* already gone */ }
	g.sevenTrackerStop = stop;
	return () => { stop(); if (g.sevenTrackerStop === stop) delete g.sevenTrackerStop; };
};

// ---- what an attempt was worth ----

/** The skill's multiplier on this character's play nearest in time before (`side` -1) or after (+1) `attempt` that has it. */
const nearestOwn = (attempt: Attempt, all: readonly Attempt[], skill: string, side: -1 | 1): number | undefined => {
	let best: Attempt | undefined;
	for (const a of all) {
		if (a === attempt || a.characterId !== attempt.characterId || !(a.own[skill] > 0)) continue;
		if (side < 0 ? a.startedAt > attempt.startedAt : a.startedAt < attempt.startedAt) continue;
		if (!best || Math.abs(a.startedAt - attempt.startedAt) < Math.abs(best.startedAt - attempt.startedAt)) best = a;
	}
	return best?.own[skill];
};

const baseWith = (attempt: Attempt, before: readonly Attempt[], ownOf: (skill: string) => number): Record<string, number> => {
	const recent = before
		.filter(a => !a.failed && a.characterId === attempt.characterId && a.startedAt < attempt.startedAt && a.startedAt >= attempt.startedAt - RECENT_MS)
		.slice(-RECENT_LIMIT)
		.filter(a => a.beatmapId === attempt.beatmapId).length;
	const block = mindblockFactor(recent);
	const tired = fatigueXp(attempt.fatigue);
	const mods = parseMods(attempt.mods);
	const medals = medals7k(attempt.characterId);
	const xpLevels = xpLevelsOf(attempt, before);
	const genesOut = !genesCounted();
	const genes = genesOut ? geneticsAt(attempt) : {};
	// its play level: the play's own, else its XP level (nothing to scale)
	const playLevel = (skill: string) => (attempt.levelKind !== 'upgrades' && attempt.levels[skill] !== undefined ? attempt.levels[skill] : xpLevels?.[skill] ?? 0);
	return Object.fromEntries(Object.entries(attempt.gains).map(([skill, xp]) => {
		// genetics stay in by default: base XP is what the character earns with the genes it has.
		// With genes switched off, the play's genes are taken out too
		const by = ownOf(skill) * (genesOut ? (genes[skill] || 1) : 1) * medals * modXp(mods, skill)
			* (MINDBLOCK.has(skill) ? block : 1) * (PHYSICAL.has(skill) ? tired : 1)
			// the level factors: a skill just prestiged earns more until it climbs back, taken out
			* (xpLevels?.[skill] !== undefined ? levelScale(skill, xpLevels[skill], playLevel(skill), attempt.accuracy) : 1);
		return [skill, by > 0 ? xp / by : 0];
	}));
};

/** Base XP per skill: the server's multipliers taken back out. Mindblock is counted off the passes before it. */
export const baseOf = (attempt: Attempt, before: readonly Attempt[]): Record<string, number> => {
	const skills = Object.keys(attempt.gains);
	if (skills.every(skill => attempt.own[skill] > 0)) return baseWith(attempt, before, skill => attempt.own[skill]);
	// a play recorded without its multipliers (imported, or no progress read): those of this
	// character's plays just before and just after it. When they disagree (a prestige or upgrade in
	// between), the one that puts the play nearest this map's other passes at the rate; with none
	// to compare, the one before. Today's only when no play has them.
	const fallback = (skill: string) => latestProgress.get(attempt.characterId)?.own[skill] || 1;
	const pick = (side: -1 | 1) => (skill: string) => attempt.own[skill] || nearestOwn(attempt, before, skill, side) || nearestOwn(attempt, before, skill, side < 0 ? 1 : -1) || fallback(skill);
	const early = pick(-1);
	const late = pick(1);
	if (skills.every(skill => Math.abs(early(skill) - late(skill)) < 1e-9)) return baseWith(attempt, before, early);
	const a = baseWith(attempt, before, early);
	const b = baseWith(attempt, before, late);
	const refs = before
		.filter(o => o !== attempt && !o.failed && o.characterId === attempt.characterId && o.beatmapId === attempt.beatmapId
			&& Math.abs(o.rate - attempt.rate) < 1e-9 && Object.keys(o.gains).every(skill => o.own[skill] > 0))
		.map(o => totalOf(baseWith(o, before, skill => o.own[skill])))
		.filter(t => t > 0)
		.sort((x, y) => x - y);
	if (!refs.length) return a;
	const ref = refs[Math.floor(refs.length / 2)];
	const off = (t: number) => (t > 0 ? Math.abs(Math.log(t / ref)) : Infinity);
	return off(totalOf(b)) < off(totalOf(a)) ? b : a;
};

export const totalOf = (xp: Record<string, number>) => Object.values(xp).reduce((a, b) => a + b, 0);

// ---- what is left to test ----

export type RateStatus = 'tested' | 'failed' | 'too easy' | 'too hard' | 'untested';

/** Where a map with these mods stands: the rule-outs, and its attempts by rate. */
export type MapTests = {
	byRate: Map<number, Attempt[]>;
	/** Rates below this gave 0 XP once: slower is only easier. */
	easyAt?: number;
	/** Rates above this failed since the last level-up. */
	hardAt?: number;
};

/**
 * The character's 7K level total now: its progress row's, or, when that cannot be read, the
 * highest any recorded play left it at (a play's levels after it, else before it). The rule-outs
 * from fails lift once this passes the total a fail was played at.
 */
export const levelSumNow = (attempts: readonly Attempt[], progress?: { levelSum: number }): number =>
	// the live play levels when they can be read; only without them, the most any play left them at
	progress ? progress.levelSum : attempts.reduce((most, a) => Math.max(most, a.levelSumAfter ?? a.levelSum), 0);

/**
 * When a fail stops skipping maps: once the level total has gained `liftAfter` levels since it
 * (5 by default), or once it is older than `resetAt` (the player's own "retest fails now").
 */
export type FailRule = {
	liftAfter: number;
	resetAt: number;
	/** a pass under this accuracy, in percent, is screened again after `liftAfter` level-ups: more levels may play it better */
	minAccuracy: number;
	/** screen nothing more than this many stars (x1 stars × rate) above the hardest pass */
	reachMargin: number;
	/** base XP/s a clean pass (at or over `minAccuracy`) must give for slower rates of that map to be screened; 0 is off */
	minXps: number;
	/**
	 * A pass at or over `minAccuracy` whose base XP/s is outside the top `topM` maps: slower rates of the
	 * map are skipped, and so are the next `skipSteps` faster ones (the fastest rate is always tried). 0 is off.
	 */
	topM: number;
	skipSteps: number;
};
export const DEFAULT_FAIL_RULE: FailRule = { liftAfter: 5, resetAt: 0, minAccuracy: 95, reachMargin: 2, minXps: 0, topM: 10, skipSteps: 3 };
const FAIL_RULE_KEY = 'seven-tracker:fail-rule';
const failRuleKeyFor = (characterId?: number) => (characterId !== undefined ? `${FAIL_RULE_KEY}:${characterId}` : FAIL_RULE_KEY);
export const readFailRule = (characterId?: number): FailRule => {
	try {
		if (characterId !== undefined) {
			const own = localStorage.getItem(failRuleKeyFor(characterId));
			if (own !== null) return { ...DEFAULT_FAIL_RULE, ...JSON.parse(own) as Partial<FailRule> };
			const legacy = localStorage.getItem(FAIL_RULE_KEY);
			if (legacy !== null) {
				const parsed = JSON.parse(legacy) as Partial<FailRule>;
				// inherit screening thresholds from legacy settings, but keep resetAt only for the legacy owner
				return { ...DEFAULT_FAIL_RULE, ...parsed, resetAt: legacyOwnerId() === characterId ? (parsed.resetAt ?? 0) : 0 };
			}
			return DEFAULT_FAIL_RULE;
		}
		return { ...DEFAULT_FAIL_RULE, ...JSON.parse(localStorage.getItem(FAIL_RULE_KEY) ?? '{}') as Partial<FailRule> };
	} catch { return DEFAULT_FAIL_RULE; }
};
export const saveFailRule = (rule: FailRule, characterId?: number) => {
	try { localStorage.setItem(failRuleKeyFor(characterId), JSON.stringify(rule)); } catch { /* not kept */ }
};
/** Whether a fail still skips maps at level total `levelSum`. */
export const failHolds = (a: Attempt, levelSum: number, rule: FailRule = DEFAULT_FAIL_RULE): boolean =>
	a.failed && !(a.startedAt <= rule.resetAt) && levelSum - a.levelSum < Math.max(1, rule.liftAfter);

export const testsOf = (attempts: readonly Attempt[], levelSum: number, rule: FailRule = DEFAULT_FAIL_RULE): Map<string, MapTests> => {
	const out = new Map<string, MapTests>();
	for (const a of attempts) {
		const key = `${a.beatmapId}|${a.mods}`;
		let t = out.get(key);
		if (!t) out.set(key, t = { byRate: new Map() });
		// rates as the game names them (x0.95): a rate sent as 0.9499999 is the same one
		const rate = round2(a.rate);
		const list = t.byRate.get(rate) ?? [];
		list.push(a);
		t.byRate.set(rate, list);
		if (!a.failed && totalOf(a.gains) <= 0) t.easyAt = Math.max(t.easyAt ?? -Infinity, rate);
		// a fail rules out the faster rates until enough levels are gained, or the player lifts it
		if (failHolds(a, levelSum, rule)) t.hardAt = Math.min(t.hardAt ?? Infinity, rate);
	}
	return out;
};

/**
 * The hardest a play may be, as its x1 stars × rate, before a fail rules it out: the easiest
 * play failed that still holds (see {@link failHolds}), of any map. Infinity when none does.
 * Stars × rate stands in for the stars at that rate, which only the server knows.
 */
export const failCeiling = (attempts: readonly Attempt[], levelSum: number, starsOf: (beatmapId: number) => number | undefined, rule: FailRule = DEFAULT_FAIL_RULE): number => {
	let ceiling = Infinity;
	for (const a of attempts) {
		if (!failHolds(a, levelSum, rule)) continue;
		const stars = starsOf(a.beatmapId);
		if (stars) ceiling = Math.min(ceiling, stars * a.rate);
	}
	return ceiling;
};

/**
 * Where a map stands at a rate. With `hardness` (its x1 stars × rate) and the `ceiling` of
 * {@link failCeiling}, anything harder than a fail that still holds is too hard.
 */
export const statusOf = (t: MapTests | undefined, rate: number, hardness?: number, ceiling = Infinity): RateStatus => {
	const here = t?.byRate.get(rate);
	if (here?.some(a => !a.failed)) return 'tested';
	if (t?.easyAt !== undefined && rate < t.easyAt) return 'too easy';
	if (t?.hardAt !== undefined && rate > t.hardAt) return 'too hard';
	if (hardness !== undefined && hardness > ceiling + 1e-9) return 'too hard';
	if (here?.length) return 'failed';
	return 'untested';
};

const round2 = (rate: number) => Math.round(rate * 100) / 100;

/**
 * The order rates are screened in: x1, then a step slower, a step faster, two slower, two faster
 * and so on, within `rates` (the ones unlocked).
 */
export const ringOrder = (rates: readonly number[]): number[] => {
	const have = new Set(rates.map(round2));
	const out: number[] = have.has(1) ? [1] : [];
	for (let k = 1; k <= 20; k++) {
		for (const r of [round2(1 - 0.05 * k), round2(1 + 0.05 * k)]) if (have.has(r)) out.push(r);
	}
	return out;
};

export type ScreenState =
	/** passed: measured */
	| 'tested'
	/** to play now */
	| 'open'
	/** passed under the accuracy bar, and enough level-ups since: to play again */
	| 'retest'
	/** opens once the rate next to it towards x1 is played */
	| 'waiting'
	/** the rate a step faster gave less XP/s than the one faster still: slower only gets worse */
	| 'slower is worse'
	/** a faster rate was passed cleanly (at the accuracy bar) and still gave too little XP/s */
	| 'too little XP'
	/** a rate at or above it gave 0 XP */
	| '0 XP'
	/** failed here, and not enough level-ups since */
	| 'failed'
	/** a fail at a slower rate, or on an easier map, holds */
	| 'too hard'
	/** far harder (x1 stars × rate) than the hardest play passed yet */
	| 'out of reach'
	/** checked off by hand: screening skips it */
	| 'checked off'
	/** a few steps above a clean pass outside the top M: skipped on the way to the next one tried */
	| 'skipped ahead';

/** The base XP/s of the `m`-th best map (each at its best rate, no mods): what a clean pass is weighed against. */
export const topCutOf = (attempts: readonly Attempt[], lengthOf: (beatmapId: number) => number | undefined, m: number): number | undefined => {
	if (!(m > 0)) return undefined;
	const ordered = [...attempts].sort((a, b) => a.startedAt - b.startedAt);
	const best = new Map<number, number>();
	for (const [key, t] of testsOf(ordered, 0)) {
		const [id, mods] = key.split('|');
		if (mods) continue;
		const length = lengthOf(Number(id));
		if (!length) continue;
		for (const [rate, list] of t.byRate) {
			const pass = list.filter(a => !a.failed).at(-1);
			if (!pass) continue;
			const xps = totalOf(baseOf(pass, ordered)) / (length / rate);
			best.set(Number(id), Math.max(best.get(Number(id)) ?? 0, xps));
		}
	}
	const sorted = [...best.values()].sort((a, b) => b - a);
	return sorted.length >= m ? sorted[m - 1] : undefined;
};

// ---- maps checked off by hand ----

/** Map and rate (`beatmapId@rate`), or a whole map (`beatmapId@*`), that screening skips: kept per character across restarts. */
const CHECKED_KEY = 'seven-tracker:checked';
const checkedKeyFor = (characterId?: number) => (characterId !== undefined ? `${CHECKED_KEY}:${characterId}` : CHECKED_KEY);
export const readChecked = (characterId?: number): Set<string> => {
	try {
		if (characterId !== undefined) {
			const own = localStorage.getItem(checkedKeyFor(characterId));
			if (own !== null) return new Set(JSON.parse(own) as string[]);
			if (legacyOwnerId() !== characterId) return new Set();
		}
		return new Set(JSON.parse(localStorage.getItem(CHECKED_KEY) ?? '[]') as string[]);
	} catch { return new Set(); }
};
const writeChecked = (set: Set<string>, characterId?: number) => {
	try { localStorage.setItem(checkedKeyFor(characterId), JSON.stringify([...set])); } catch { /* not kept */ }
};
export const checkedKey = (beatmapId: number, rate?: number) => `${beatmapId}@${rate === undefined ? '*' : round2(rate)}`;
/** Check a map at a rate (or every rate) off, or back on. */
export const toggleChecked = (beatmapId: number, rate?: number, characterId?: number): boolean => {
	const set = readChecked(characterId);
	const key = checkedKey(beatmapId, rate);
	const on = !set.has(key);
	if (on) set.add(key); else set.delete(key);
	writeChecked(set, characterId);
	return on;
};
export const clearChecked = (characterId?: number) => writeChecked(new Set(), characterId);
export const isChecked = (set: Set<string>, beatmapId: number, rate: number) => set.has(checkedKey(beatmapId)) || set.has(checkedKey(beatmapId, rate));

/**
 * How hard a play may be (x1 stars × rate) to be screened: `margin` stars above the hardest play
 * passed yet. Infinity before any pass, so the first plays find where the character stands.
 */
export const reachOf = (attempts: readonly Attempt[], starsOf: (beatmapId: number) => number | undefined, margin: number): number => {
	let hardest = -Infinity;
	for (const a of attempts) {
		const stars = !a.failed ? starsOf(a.beatmapId) : undefined;
		if (stars) hardest = Math.max(hardest, stars * a.rate);
	}
	return hardest === -Infinity ? Infinity : hardest + margin;
};

export type ScreenContext = {
	/** the level total now ({@link levelSumNow}) */
	levelSum: number;
	rule: FailRule;
	/** the map's base XP / s at a rate, from its last pass there */
	xpsAt: (rate: number) => number | undefined;
	/** the map's x1 stars */
	stars: number;
	/** {@link failCeiling} */
	ceiling: number;
	/** the hardest a play may be (x1 stars × rate) to be screened: {@link reachOf} */
	reach?: number;
	/** the base XP/s of the top M-th map ({@link topCutOf}): a clean pass under it skips rates. Unset: off */
	topCut?: number;
	/** the fastest rate the character has unlocked: always tried, however many rates are skipped */
	maxRate?: number;
	/** the map, and the maps and rates checked off by hand ({@link readChecked}) */
	beatmapId?: number;
	checked?: Set<string>;
};

/**
 * Where a map stands at a rate in screening. From x1 outwards, a step at a time:
 * - slower: a rate opens once the one a step faster is played; if that one failed, slower may
 *   pass; if it passed, slower stays open only while going slower raised XP/s (from x1 down);
 * - faster: a rate opens once the one a step slower passed; a fail closes everything faster (and
 *   every harder map) until the level-ups the rule asks for;
 * - a pass under the accuracy bar opens again after the same level-ups.
 */
export const screenState = (t: MapTests | undefined, rate: number, c: ScreenContext): ScreenState => {
	const r = round2(rate);
	if (c.beatmapId !== undefined && c.checked && isChecked(c.checked, c.beatmapId, r)) return 'checked off';
	const at = (x: number) => t?.byRate.get(round2(x)) ?? [];
	const passed = (x: number) => at(x).some(a => !a.failed);
	const last = at(r).filter(a => !a.failed).at(-1);
	if (last) {
		const low = last.accuracy !== undefined && last.accuracy * 100 < c.rule.minAccuracy;
		return low && c.levelSum - last.levelSum >= Math.max(1, c.rule.liftAfter) ? 'retest' : 'tested';
	}
	if (t?.easyAt !== undefined && r < t.easyAt) return '0 XP';
	// a rate passed at or over the accuracy bar that still gave less than the top M maps: playing it
	// slower gives no more, and a few steps faster are not worth screening one by one
	const weak = (x: number) => {
		if (c.topCut === undefined) return false;
		const clean = at(x).filter(a => !a.failed).at(-1);
		const xps = clean && c.xpsAt(x);
		return clean?.accuracy !== undefined && clean.accuracy * 100 >= c.rule.minAccuracy && xps !== undefined && xps < c.topCut;
	};
	if (t) for (const x of t.byRate.keys()) if (x > r && weak(x)) return 'too little XP';
	const reach = c.reach ?? Infinity;
	if (c.stars * r > reach + 1e-9) return 'out of reach';
	if (at(r).some(a => failHolds(a, c.levelSum, c.rule))) return 'failed';
	if (r >= 1) {
		if (t?.hardAt !== undefined && r > t.hardAt) return 'too hard';
		if (c.stars * r > c.ceiling + 1e-9) return 'too hard';
		// the fastest rate passed below this one, if a weak pass: the next `skipSteps` rates are skipped
		const below = t ? [...t.byRate.keys()].filter(x => x < r - 1e-9 && x >= 1 && passed(x)).sort((a, b) => b - a)[0] : undefined;
		if (below !== undefined && weak(below)) {
			const jump = Math.min(round2(below + (Math.max(0, c.rule.skipSteps ?? 0) + 1) * 0.05), c.maxRate ?? 1.5);
			if (r < jump - 1e-9) return 'skipped ahead';
			if (Math.abs(r - jump) < 1e-9) return 'open';
		}
		return r === 1 || passed(r - 0.05) ? 'open' : 'waiting';
	}
	const faster = round2(r + 0.05);
	// the rate a step faster is out of reach: this one, slowed into reach, is where the map starts
	if (c.stars * faster > reach + 1e-9 && !at(faster).length) return 'open';
	if (!at(faster).length) return 'waiting';
	if (!passed(faster)) return 'open';
	if (faster >= 1) return 'open';
	const here = c.xpsAt(faster) ?? 0;
	const above = c.xpsAt(faster + 0.05);
	return above === undefined || here > above ? 'open' : 'slower is worse';
};

/** Every third rate, x1 and the fastest: addon-sim's screening grid (`screenRates`). */
export const screenRates = (rates: readonly number[]): number[] =>
	rates.length <= 5 ? [...rates] : rates.filter((rate, i) => i % 3 === 0 || i === rates.length - 1 || rate === 1);

// ---- Accuracy farm heuristic (from 4K bots/character.ts factorXP) ----

const NOTES_CB = cubic_bezier(0.62, 0.16, 0.5, 0.83);
const LENGTH_CB = cubic_bezier(0.2, 0, 0.75, 0);
const XP_CB = cubic_bezier(0.96, -1.09, 0.27, 1.02);

/** `xpFactorForLength`: 1x at <= 2:00, 3x at >= 5:00. */
export const accLengthFactor = (playedSec: number): number => {
	const ms = playedSec * 1000;
	const t = Math.min(1, Math.max(0, (ms - 120_000) / 180_000));
	return 1 + LENGTH_CB(t) * 2;
};

/** `highDensityBasedNotesFactor`: 0x..1x note-count multiplier for Accuracy. */
export const accNotesFactor = (level: number, notes: number): number => {
	const lo = tr(level, [0, 70], [0, 400]);
	const hi = tr(level, [20, 100], [800, 1800]);
	return NOTES_CB(norm(notes, [lo, hi]));
};

/** `mapXP`: non-linear boost over raw XP in [0, 1000]. */
export const accMapXp = (raw: number): number => raw + XP_CB(norm(raw, [0, 1000])) * raw;

/** Error function approximation (Abramowitz & Stegun 7.1.26, max error 1.5e-7). */
const erf = (x: number): number => {
	const sign = x < 0 ? -1 : 1;
	const ax = Math.abs(x);
	const t = 1 / (1 + 0.3275911 * ax);
	const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-ax * ax);
	return sign * y;
};

/** Expected osu!mania accuracy (0..1) for a Gaussian hit cloud N(0, sigmaMs^2) at `od` (and optional HR). */
export const expectedManiaAcc = (sigmaMs: number, od: number, hr = false): number => {
	if (!(sigmaMs > 0)) return 1;
	const scale = hr ? 1 / 1.4 : 1;
	const d = Math.SQRT2 * sigmaMs;
	const p300 = erf(Math.max(1, (64 - 3 * od) * scale) / d);
	const p200 = erf(Math.max(1, (97 - 3 * od) * scale) / d);
	const p100 = erf(Math.max(1, (127 - 3 * od) * scale) / d);
	const p50 = erf(Math.max(1, (151 - 3 * od) * scale) / d);
	return p300 + (2 / 3) * (p200 - p300) + (1 / 3) * (p100 - p200) + (1 / 6) * (p50 - p100);
};

/** Invert `expectedManiaAcc` to find the empirical hit-error sigma (ms) that produces `acc` at `od`. */
export const invertSigma = (acc: number, od: number, hr = false): number => {
	if (acc >= 0.99995) return 5;
	if (acc <= 0.1) return 120;
	let lo = 1, hi = 120;
	for (let i = 0; i < 28; i++) {
		const mid = (lo + hi) / 2;
		if (expectedManiaAcc(mid, od, hr) > acc) lo = mid;
		else hi = mid;
	}
	return (lo + hi) / 2;
};

const weightedMedian = (samples: { value: number; at: number }[], maxCount = 2, decay = 0.85): number | undefined => {
	if (!samples.length) return undefined;
	const recent = [...samples].sort((a, b) => b.at - a.at).slice(0, maxCount);
	const weighted = recent.map((s, i) => ({ value: s.value, w: decay ** i })).sort((a, b) => a.value - b.value);
	const half = weighted.reduce((sum, x) => sum + x.w, 0) / 2;
	let acc = 0;
	for (const x of weighted) {
		acc += x.w;
		if (acc >= half) return x.value;
	}
	return weighted[weighted.length - 1]?.value;
};

export type AccSigmaSample = {
	beatmapId: number;
	rate: number;
	acc: number;
	od: number;
	hr: boolean;
	value: number;
	at: number;
};

export type AccSigmaFit = {
	sigmaRice: number;
	sigmaLn: number;
	riceSamples: number;
	lnSamples: number;
	riceUsed: AccSigmaSample[];
	lnUsed: AccSigmaSample[];
};

/**
 * Fit empirical hit-error sigma (ms) for rice and LN from recorded zero-strain 7K plays
 * (plays where Accuracy earned >= 80% of total XP), exponentially weighted toward recent plays.
 */
export const fitAccSigma = (
	attempts: readonly Attempt[],
	infoOf: (beatmapId: number) => { od: number; lnRatio: number } | undefined,
): AccSigmaFit => {
	const rice: AccSigmaSample[] = [];
	const ln: AccSigmaSample[] = [];
	for (const a of attempts) {
		if (a.failed || a.accuracy === undefined || a.accuracy <= 0.5) continue;
		const tot = totalOf(a.gains);
		const accXp = a.gains.accuracy ?? 0;
		if (tot <= 0 || accXp / tot < 0.8) continue;
		const info = infoOf(a.beatmapId);
		if (!info) continue;
		const hr = parseMods(a.mods).includes('HR');
		const s = invertSigma(a.accuracy, info.od, hr);
		const sample: AccSigmaSample = { beatmapId: a.beatmapId, rate: a.rate, acc: a.accuracy, od: info.od, hr, value: s, at: a.startedAt };
		if (info.lnRatio >= 0.3) ln.push(sample);
		else rice.push(sample);
	}
	const riceUsed = [...rice].sort((a, b) => b.at - a.at).slice(0, 2);
	const lnUsed = [...ln].sort((a, b) => b.at - a.at).slice(0, 2);
	const sigmaRice = weightedMedian(rice) ?? weightedMedian(ln) ?? 14;
	const sigmaLn = weightedMedian(ln) ?? sigmaRice;
	return { sigmaRice, sigmaLn, riceSamples: riceUsed.length, lnSamples: lnUsed.length, riceUsed, lnUsed };
};

/**
 * Closed-form Accuracy farm prediction for a `(map, rate)` assuming zero non-Accuracy strain (`pureness = 1`).
 * Uses fitted `sigmaRice`/`sigmaLn` + `od` to predict nomod `xpScore` acc, `+HR` displayed acc, and Est. Acc XP/s.
 */
export const accFarmScore = (
	lengthSec: number,
	notes: number,
	rate: number,
	level: number,
	opts: { od?: number; lnRatio?: number; sigmaRice?: number; sigmaLn?: number; hr?: boolean; delaySec?: number } = {},
) => {
	const { od = 8, lnRatio = 0, sigmaRice = 14, sigmaLn = sigmaRice, hr = true, delaySec = 30 } = opts;
	const playedSec = lengthSec / rate;
	const sigma = sigmaRice * (1 - lnRatio) + sigmaLn * lnRatio;
	const estNomodAcc = expectedManiaAcc(sigma, od, false);
	const estHrAcc = expectedManiaAcc(sigma, od, true);
	const lvlMult = lowLevelBoost(level);
	const scoreMult = scoreFactor('accuracy', level, estNomodAcc);
	const lenMult = accLengthFactor(playedSec);
	const noteMult = accNotesFactor(level, notes);
	const raw = lvlMult * scoreMult * noteMult * lenMult * 1000;
	const xp = accMapXp(raw) * (hr ? 1.1 : 1);
	const perSec = playedSec > 0 ? xp / (playedSec + delaySec) : 0;
	return { playedSec, lenMult, noteMult, scoreMult, estNomodAcc, estHrAcc, perSec };
};

export { modsKey, parseMods };
