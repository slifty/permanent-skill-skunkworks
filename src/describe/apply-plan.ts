import { runInOrder } from "../concurrency.ts";
import { hasUtcOffset } from "../dates/edtf.ts";
import { updateRecord } from "../permanent/metadata.ts";
import { readRecordFields } from "../permanent/view.ts";
import { digestOf } from "../stories/progress.ts";
import { readPlan } from "./plan.ts";
import type { PermanentClient } from "../permanent/api.ts";
import type { RecordView } from "../permanent/view.ts";
import type { StoryProgress } from "../stories/progress.ts";
import type { PlanEntry } from "./plan.ts";

type Field = "title" | "description" | "altText" | "date";

const FIELDS: Field[] = ["title", "description", "altText", "date"];

export interface PlanRequest {
	client: PermanentClient;
	progress: StoryProgress;
	path: string;
	deadline: number;
}

export interface PlanReport {
	done: boolean;
	updated: Array<{ recordId: number; fields: Field[] }>;
	keptExisting: Array<{ recordId: number; fields: Field[] }>;
	alreadyApplied: number;
	failed: Array<{ recordId: number; error: string }>;
	remaining: number;
}

const describe = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const DATED_ENTRY_VERSION = 2;
const OFFSET_ENTRY_VERSION = 3;

const versionedDigest = (version: number, entry: PlanEntry): string =>
	digestOf({ version, entry });

const entryDigest = (entry: PlanEntry): string =>
	entry.date === undefined
		? digestOf(entry)
		: versionedDigest(
				hasUtcOffset(entry.date) ? OFFSET_ENTRY_VERSION : DATED_ENTRY_VERSION,
				entry,
			);

const digestsWithWrongDates = (entry: PlanEntry): string[] => [
	digestOf(entry),
	versionedDigest(DATED_ENTRY_VERSION, entry),
];

const onlyDate = ({ recordId, date, overwrite }: PlanEntry): PlanEntry => ({
	recordId,
	date,
	overwrite,
});

const fieldsToWrite = (
	entry: PlanEntry,
	current: RecordView,
): { write: Field[]; keep: Field[] } => {
	const proposed = FIELDS.filter((field) => entry[field] !== undefined);
	const replaceable = (field: Field): boolean =>
		entry.overwrite === true ||
		(Array.isArray(entry.overwrite) && entry.overwrite.includes(field));
	const keep = proposed.filter(
		(field) => current[field] !== undefined && !replaceable(field),
	);
	return { write: proposed.filter((field) => !keep.includes(field)), keep };
};

const writeFields = async (
	client: PermanentClient,
	archiveId: number,
	entry: PlanEntry,
	fields: Field[],
): Promise<void> => {
	const chosen = (field: Field): string | undefined =>
		fields.includes(field) ? entry[field] : undefined;
	await updateRecord(client, archiveId, entry.recordId, {
		title: chosen("title"),
		description: chosen("description"),
		altText: chosen("altText"),
		date: chosen("date"),
	});
};

export const applyDescriptionPlan = async (
	request: PlanRequest,
): Promise<PlanReport> => {
	const plan = await readPlan(request.path);
	const report: PlanReport = {
		done: false,
		updated: [],
		keptExisting: [],
		alreadyApplied: 0,
		failed: [],
		remaining: 0,
	};
	const progress = { processed: 0 };
	const finishedAll = await runInOrder(plan.entries, async (entry) => {
		if (Date.now() >= request.deadline) {
			return false;
		}
		progress.processed += 1;
		const key = `describe:${entry.recordId}`;
		const digest = entryDigest(entry);
		if (await request.progress.isApplied(key, digest)) {
			report.alreadyApplied += 1;
			return true;
		}
		try {
			const current = await readRecordFields(
				request.client,
				plan.archiveId,
				entry.recordId,
			);
			const onlyDateIsWrong = await request.progress.isAnyApplied(
				key,
				digestsWithWrongDates(entry),
			);
			const { write, keep } = fieldsToWrite(
				onlyDateIsWrong ? onlyDate(entry) : entry,
				current,
			);
			if (write.length > 0) {
				await writeFields(request.client, plan.archiveId, entry, write);
				report.updated.push({ recordId: entry.recordId, fields: write });
			}
			if (keep.length > 0) {
				report.keptExisting.push({ recordId: entry.recordId, fields: keep });
			}
			await request.progress.markApplied(key, digest);
		} catch (error) {
			report.failed.push({ recordId: entry.recordId, error: describe(error) });
		}
		return true;
	});
	report.remaining = plan.entries.length - progress.processed;
	report.done = finishedAll && report.failed.length === 0;
	return report;
};
