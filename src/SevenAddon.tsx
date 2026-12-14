/**
 * 7K tracker: every 7K play recorded off the game's socket as it finishes (7K has
 * no sim), a panel of what each map and rate is worth in base XP per second, and
 * a small box at song select with the selected difficulty's last play.
 *
 * The panel is mounted for the add-on's whole life and only hidden when closed.
 */

import { gameCharacter, gameDb, type CharacterRow } from '@oss-idle/addon-sdk';
import { ReactAddon } from '@oss-idle/addon-sdk/react';
import type { ReactNode } from 'react';
import { attemptCountsByCharacter, recordPlays, sentCharacters, serverCharacterId, sevenCharacterId } from './engine/seven.js';
import SevenBox from './ui/SevenBox.js';
import SevenView from './ui/SevenView.js';
import styles from './ui/styles.css';

const TOGGLE = 'Ctrl+Shift+J';

export type CharacterChoice = {
	id: number;
	name: string;
	generation?: number;
	local?: boolean;
	plays: number;
};

export class SevenAddon extends ReactAddon {

	private open = false;
	/** Bumped on each 7K play recorded: the panel and the box read the record again. */
	private version = 0;
	private characters: CharacterChoice[] = [];
	private liveId?: number;
	private selectedId?: number;
	private escape?: () => void;

	constructor() {
		super({ name: '7K tracker', overlayId: 'seven-tracker', styles });
	}

	private activeCharacter(): CharacterChoice | undefined {
		const id = this.selectedId ?? this.liveId;
		return this.characters.find(c => c.id === id) ?? this.characters[0];
	}

	private async syncCharacters(): Promise<void> {
		let rows: CharacterRow[] = [];
		let dbLive: CharacterRow | undefined;
		try {
			[rows, dbLive] = await Promise.all([
				gameCharacter.list().catch(() => [] as CharacterRow[]),
				gameCharacter.live().catch(() => undefined),
			]);
		} catch { /* database not open yet */ }
		const [apiId] = await Promise.all([serverCharacterId().catch(() => undefined)]);
		const wsId = sevenCharacterId();
		const counts = attemptCountsByCharacter();
		const byId = new Map<number, CharacterChoice>();
		for (const row of rows) {
			const id = Number(row.id);
			if (!Number.isFinite(id)) continue;
			byId.set(id, {
				id,
				name: String(row.name || `Character #${id}`),
				generation: Number(row.generation) || undefined,
				local: Number(row.local) === 1,
				plays: counts.get(id)?.count ?? 0,
			});
		}
		for (const s of sentCharacters()) {
			const existing = byId.get(s.id);
			if (existing) {
				if (!existing.generation && s.generation) existing.generation = s.generation;
			} else {
				byId.set(s.id, {
					id: s.id,
					name: s.name || `Character #${s.id}`,
					generation: s.generation,
					local: s.id < 0,
					plays: counts.get(s.id)?.count ?? 0,
				});
			}
		}
		for (const [id, info] of counts) {
			if (!byId.has(id)) {
				byId.set(id, { id, name: `Character #${id}`, local: id < 0, plays: info.count });
			}
		}
		const detectedLive = apiId ?? wsId ?? (dbLive ? Number(dbLive.id) : undefined);
		if (detectedLive !== undefined && !byId.has(detectedLive)) {
			byId.set(detectedLive, { id: detectedLive, name: `Character #${detectedLive}`, local: detectedLive < 0, plays: counts.get(detectedLive)?.count ?? 0 });
		}
		const nextList = [...byId.values()];
		const prevLive = this.liveId;
		const prevSelected = this.selectedId;
		const prevKey = this.characters.map(c => `${c.id}:${c.name}:${c.plays}`).join('|');
		const nextKey = nextList.map(c => `${c.id}:${c.name}:${c.plays}`).join('|');
		this.characters = nextList;
		this.liveId = detectedLive;
		// follow the live character automatically unless the user manually picked a different one
		if (this.selectedId === undefined || (detectedLive !== undefined && detectedLive !== prevLive && this.selectedId === prevLive)) {
			this.selectedId = detectedLive ?? nextList[0]?.id;
		}
		if (prevKey !== nextKey || prevLive !== this.liveId || prevSelected !== this.selectedId) {
			this.refresh();
		}
	}

	private selectCharacter(id: number): void {
		if (this.selectedId === id) return;
		this.selectedId = id;
		this.refresh();
	}

	protected override async onReady(): Promise<void> {
		this.own(this.hotkeys.register(TOGGLE, () => this.toggle(), { allowInText: true }));
		this.log.info(`ready - press ${TOGGLE} to open`);
		gameDb.ready().catch(() => this.log.warn('game database never opened'));

		void this.syncCharacters();
		const timer = setInterval(() => void this.syncCharacters(), 10_000);
		this.own(() => clearInterval(timer));
		this.own(recordPlays(
			() => this.liveId ?? this.activeCharacter()?.id,
			() => { this.version++; void this.syncCharacters(); this.refresh(); },
			() => this.strainNow(),
		));
	}

	/** The strain minutes the server has for the signed-in character (the API's /me fatigue.minutes). */
	private async strainNow(): Promise<number | undefined> {
		const api = (this.host as { api?: { me(): Promise<unknown> } } | undefined)?.api;
		if (!api) return undefined;
		try {
			const me = await api.me() as { fatigue?: { minutes?: unknown } };
			const minutes = Number(me?.fatigue?.minutes);
			return Number.isFinite(minutes) ? minutes : undefined;
		} catch {
			return undefined;
		}
	}

	private toggle(): void {
		this.open = !this.open;
		this.escape?.();
		this.escape = this.open ? this.hotkeys.register('Escape', () => this.toggle(), { allowInText: true }) : undefined;
		if (this.open) void this.syncCharacters();
		this.refresh();
	}

	protected render(): ReactNode {
		const active = this.activeCharacter();
		return (
			<>
				<div style={{ display: this.open ? 'contents' : 'none' }} aria-hidden={!this.open}>
					<div className="backdrop" onClick={() => this.toggle()} />
					<div className="panel" role="dialog" aria-label="7K tracker">
						<SevenView
							character={active}
							characters={this.characters}
							liveId={this.liveId}
							onSelectCharacter={id => this.selectCharacter(id)}
							version={this.version}
							onClose={() => this.toggle()}
						/>
					</div>
				</div>
				{!this.open && <SevenBox character={active} version={this.version} />}
			</>
		);
	}
}
