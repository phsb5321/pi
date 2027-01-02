/** Tracks per-turn snapshot tree IDs in a bounded ring buffer. */

export interface SnapshotRecord {
	turnIndex: number;
	messageEntryId: string;
	treeId: string;
	timestamp: number;
	label: string;
}

const MAX_RECORDS = 200;

export class SnapshotManager {
	private records: SnapshotRecord[] = [];

	add(record: SnapshotRecord): void {
		this.records.push(record);
		if (this.records.length > MAX_RECORDS) {
			this.records.splice(0, this.records.length - MAX_RECORDS);
		}
	}

	getAll(): SnapshotRecord[] {
		return this.records.slice();
	}

	getLatest(): SnapshotRecord | undefined {
		return this.records.at(-1);
	}

	findByLabel(label: string): SnapshotRecord | undefined {
		return this.records.find((r) => r.label === label);
	}

	findByTurnIndex(turnIndex: number): SnapshotRecord | undefined {
		return this.records.find((r) => r.turnIndex === turnIndex);
	}

	findByTreePrefix(prefix: string): SnapshotRecord | undefined {
		return this.records.find((r) => r.treeId.startsWith(prefix));
	}

	size(): number {
		return this.records.length;
	}
}
