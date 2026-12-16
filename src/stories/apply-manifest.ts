import { runInOrder } from "../concurrency.ts";
import { edtfToDisplayRange, hasUtcOffset } from "../dates/edtf.ts";
import { readManifest, writeManifest } from "../manifest/file.ts";
import {
	findArchive,
	findOrCreateFolder,
	getFolderContents,
	isPublicKind,
} from "../permanent/folders.ts";
import {
	addRecordKeywords,
	updateFolder,
	updateRecord,
} from "../permanent/metadata.ts";
import {
	processingField,
	settledRecords,
	uploadStory,
} from "./upload-story.ts";
import { presentFolder } from "./present-folder.ts";
import { checkStoryOnPermanent } from "./verify.ts";
import { digestOf } from "./progress.ts";
import type { StoryManifest } from "../manifest/schema.ts";
import type { PermanentClient } from "../permanent/api.ts";
import type {
	ArchiveSummary,
	FolderContents,
	FolderSummary,
} from "../permanent/folders.ts";
import type { UploadLedger } from "../uploads/ledger.ts";
import type { Mismatch } from "./verify.ts";
import type { StoryProgress } from "./progress.ts";

type ManifestStory = StoryManifest["stories"][number];
type ManifestItem = ManifestStory["items"][number];
type Sharing = NonNullable<StoryManifest["event"]["sharing"]>;

export interface ApplyRequest {
	client: PermanentClient;
	ledger: UploadLedger;
	progress: StoryProgress;
	archiveId: number;
	parentFolderId: number;
	manifestPath: string;
	allowPublic: boolean;
	deadline: number;
	processingPollMilliseconds?: number | undefined;
}

interface ApplyContext extends ApplyRequest {
	archive: ArchiveSummary;
	manifest: StoryManifest;
}

export interface StoryReport {
	title: string;
	folderId: number;
	items: number;
	onPermanent: number;
	described: number;
	conflicts: Array<{ path: string; fileName: string }>;
	failed: Array<{ path: string; error: string }>;
	recordIds: number[];
	processing?: number;
	presented?: boolean;
	mismatches?: Mismatch[];
	waitingFor?: string;
}

export interface ApplyReport {
	done: boolean;
	eventFolderId: number;
	eventProblem?: string;
	notStarted?: string[];
	sharing: Sharing | "not_asked" | "already_public";
	stories: StoryReport[];
}

interface DescribeOutcome {
	described: number;
	failed: Array<{ path: string; error: string }>;
	finished: boolean;
}

const describe = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const timeLeft = (context: ApplyContext): boolean =>
	Date.now() < context.deadline;

const resolveFolder = async (
	context: ApplyContext,
	parent: FolderContents,
	title: string,
	knownFolderId: number | undefined,
): Promise<FolderSummary> => {
	const known = parent.folders.find(
		(folder) => folder.folderId === knownFolderId,
	);
	if (known === undefined) {
		return (await findOrCreateFolder(context.client, parent, title)).folder;
	}
	if (known.name !== title) {
		await updateFolder(context.client, context.archive, {
			folderId: known.folderId,
			folderLinkId: known.folderLinkId,
			archiveNbr: known.archiveNbr,
			name: title,
		});
	}
	return { ...known, name: title };
};

const applyKeywords = async (
	context: ApplyContext,
	recordId: number,
	keywords: string[],
): Promise<void> => {
	const keyFor = (keyword: string): string =>
		`keyword:${recordId}:${keyword.trim().toLowerCase()}`;
	const unique = [...new Set(keywords.map((keyword) => keyword.trim()))];
	const added = await Promise.all(
		unique.map(
			async (keyword) =>
				await context.progress.isApplied(keyFor(keyword), "added"),
		),
	);
	const missing = unique.filter((_keyword, index) => added[index] !== true);
	await addRecordKeywords(context.client, context.archive, recordId, missing);
	await Promise.all(
		missing.map(async (keyword) => {
			await context.progress.markApplied(keyFor(keyword), "added");
		}),
	);
};

const OVERWRITTEN_EDTF_VERSION = 2;
const ITEM_METADATA_VERSION = 3;
const OFFSET_ITEM_METADATA_VERSION = 4;
const VERSIONS_WITH_WRONG_DATES = [
	OVERWRITTEN_EDTF_VERSION,
	ITEM_METADATA_VERSION,
];

const applyItemMetadata = async (
	context: ApplyContext,
	recordId: number,
	item: ManifestItem,
): Promise<void> => {
	const { keywords = [], ...details } = item;
	const key = `record:${recordId}`;
	const digestFor = (version: number): string => digestOf({ version, details });
	const digest = digestFor(
		hasUtcOffset(details.date)
			? OFFSET_ITEM_METADATA_VERSION
			: ITEM_METADATA_VERSION,
	);
	if (!(await context.progress.isApplied(key, digest))) {
		const onlyDateIsWrong = await context.progress.isAnyApplied(
			key,
			VERSIONS_WITH_WRONG_DATES.map(digestFor),
		);
		await updateRecord(
			context.client,
			context.archiveId,
			recordId,
			onlyDateIsWrong
				? { date: details.date }
				: {
						title: details.title,
						description: details.description,
						date: details.date,
						location: details.location,
						altText: details.altText,
					},
		);
		await context.progress.markApplied(key, digest);
	}
	await applyKeywords(context, recordId, keywords);
};

const describeItems = async (
	context: ApplyContext,
	story: ManifestStory,
	recordIdsByPath: Map<string, number>,
): Promise<DescribeOutcome> => {
	const outcome: DescribeOutcome = {
		described: 0,
		failed: [],
		finished: true,
	};
	const reachedEnd = await runInOrder(story.items, async (item) => {
		const recordId = recordIdsByPath.get(item.path);
		if (recordId === undefined) {
			return true;
		}
		if (!timeLeft(context)) {
			return false;
		}
		try {
			await applyItemMetadata(context, recordId, item);
			outcome.described += 1;
		} catch (error) {
			outcome.failed.push({ path: item.path, error: describe(error) });
		}
		return true;
	});
	outcome.finished = reachedEnd && outcome.failed.length === 0;
	return outcome;
};

const rememberFolder = async (
	context: ApplyContext,
	owner: { permanentFolderId?: number | undefined },
	folderId: number,
): Promise<void> => {
	if (owner.permanentFolderId === folderId) {
		return;
	}
	Object.assign(owner, { permanentFolderId: folderId });
	await writeManifest(context.manifestPath, context.manifest);
};

interface StoryInFolder {
	folder: FolderSummary;
	story: ManifestStory;
	recordIdsByPath: Map<string, number>;
}

const tryPresentStory = async (
	context: ApplyContext,
	{ folder, story, recordIdsByPath }: StoryInFolder,
	report: StoryReport,
): Promise<boolean> => {
	const coverRecordId =
		story.cover === undefined ? undefined : recordIdsByPath.get(story.cover);
	try {
		await presentFolder(context, folder, {
			description: story.description,
			coverRecordId,
		});
		return true;
	} catch (error) {
		report.failed.push({ path: story.title, error: describe(error) });
		return false;
	}
};

interface StoryState {
	remaining: number;
	processing: number;
	failed: number;
	mismatches: number;
	presented: boolean;
	described: boolean;
}

const whyUnfinished = (
	context: ApplyContext,
	state: StoryState,
): string | undefined =>
	(
		[
			[state.failed > 0, "files that failed: see failed"],
			[state.mismatches > 0, "details Permanent didn't keep: see mismatches"],
			[
				state.processing > 0,
				`Permanent to finish processing ${state.processing} file(s)`,
			],
			[state.remaining > 0, `${state.remaining} file(s) still to upload`],
			[!timeLeft(context), "more time: this call ran out"],
			[!state.described, "more files to describe"],
			[!state.presented, "the folder's narrative and date order"],
		] satisfies Array<[boolean, string]>
	).find(([applies]) => applies)?.[1];

const applyStory = async (
	context: ApplyContext,
	eventFolderId: number,
	story: ManifestStory,
): Promise<{ report: StoryReport; finished: boolean }> => {
	const eventFolder = await getFolderContents(
		context.client,
		context.archiveId,
		eventFolderId,
	);
	const folder = await resolveFolder(
		context,
		eventFolder,
		story.title,
		story.permanentFolderId,
	);
	await rememberFolder(context, story, folder.folderId);
	const { upload, recordIdsByPath, processing, settled, failed } =
		await uploadStory(context, folder, story);
	const described = await describeItems(
		context,
		story,
		settledRecords(recordIdsByPath, processing),
	);
	const report: StoryReport = {
		title: story.title,
		folderId: folder.folderId,
		items: story.items.length,
		onPermanent: recordIdsByPath.size,
		described: described.described,
		conflicts: upload.conflicts,
		failed: [...failed, ...described.failed],
		recordIds: [...recordIdsByPath.values()],
		...processingField(processing),
	};
	report.presented =
		settled &&
		timeLeft(context) &&
		(await tryPresentStory(
			context,
			{ folder, story, recordIdsByPath },
			report,
		));
	const mismatches =
		report.presented && described.finished
			? await checkStoryOnPermanent({
					client: context.client,
					progress: context.progress,
					archiveId: context.archiveId,
					ledger: context.ledger,
					folderId: folder.folderId,
					story,
					recordIdsByPath,
				})
			: [];
	if (mismatches.length > 0) {
		report.mismatches = mismatches;
	}
	const waitingFor = whyUnfinished(context, {
		remaining: upload.remaining.length,
		processing: processing.size,
		failed: report.failed.length,
		mismatches: mismatches.length,
		presented: report.presented,
		described: described.finished,
	});
	if (waitingFor !== undefined) {
		report.waitingFor = waitingFor;
	}
	return { report, finished: waitingFor === undefined };
};

export const applyStoryManifest = async (
	request: ApplyRequest,
): Promise<ApplyReport> => {
	const manifest = await readManifest(request.manifestPath);
	const archive = await findArchive(request.client, request.archiveId);
	const context: ApplyContext = { ...request, archive, manifest };
	const parent = await getFolderContents(
		request.client,
		request.archiveId,
		request.parentFolderId,
	);
	if (isPublicKind(parent.kind) && !request.allowPublic) {
		throw new Error(
			`"${parent.name}" is public: anything put there is visible to everyone. Use a folder in My Files instead, or ask the member before passing allowPublic.`,
		);
	}
	const eventFolder = await resolveFolder(
		context,
		parent,
		manifest.event.title,
		manifest.event.permanentFolderId,
	);
	await rememberFolder(context, manifest.event, eventFolder.folderId);
	const sharing = isPublicKind(parent.kind)
		? "already_public"
		: (manifest.event.sharing ?? "not_asked");
	const stories: StoryReport[] = [];
	const unfinished: string[] = [];
	const reachedEnd = await runInOrder(manifest.stories, async (story) => {
		if (!timeLeft(context)) {
			return false;
		}
		const { report, finished } = await applyStory(
			context,
			eventFolder.folderId,
			story,
		);
		stories.push(report);
		if (!finished) {
			unfinished.push(story.title);
		}
		return true;
	});
	if (!reachedEnd || unfinished.length > 0) {
		const notStarted = manifest.stories
			.slice(stories.length)
			.map((story) => story.title);
		return {
			done: false,
			eventFolderId: eventFolder.folderId,
			...(notStarted.length > 0 ? { notStarted } : {}),
			sharing,
			stories,
		};
	}
	try {
		await presentFolder(context, eventFolder, {
			description: manifest.event.description,
			date:
				manifest.event.date === undefined
					? undefined
					: edtfToDisplayRange(manifest.event.date),
		});
	} catch (error) {
		return {
			done: false,
			eventFolderId: eventFolder.folderId,
			eventProblem: describe(error),
			sharing,
			stories,
		};
	}
	return {
		done: true,
		eventFolderId: eventFolder.folderId,
		sharing,
		stories,
	};
};
