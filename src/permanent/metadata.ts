import { z } from "zod";
import { edtfToDisplayDate } from "../dates/edtf.ts";
import type { PermanentClient } from "./api.ts";

export interface ArchiveRef {
	archiveId: number;
	archiveNbr: string;
}

export interface PlaceInput {
	name?: string | undefined;
	latitude?: number | undefined;
	longitude?: number | undefined;
}

export interface RecordDetails {
	title?: string | undefined;
	description?: string | undefined;
	date?: string | undefined;
	location?: PlaceInput | undefined;
	altText?: string | undefined;
}

export interface FolderDate {
	edtf: string;
	start: string;
	end: string;
}

export interface FolderDetails {
	folderId: number;
	folderLinkId: number;
	archiveNbr?: string | undefined;
	name?: string | undefined;
	description?: string | undefined;
	coverArchiveNbr?: string | undefined;
	sortByDate?: boolean | undefined;
	date?: FolderDate | undefined;
}

export const SORT_BY_DATE = "sort.display_date_asc";

const editableRecord = z.looseObject({
	recordId: z.number(),
	displayName: z.string().nullish(),
	description: z.string().nullish(),
	displayDT: z.string().nullish(),
	displayEndDT: z.string().nullish(),
	publicDT: z.string().nullish(),
	note: z.string().nullish(),
	altText: z.string().nullish(),
	locnId: z.number().nullish(),
});

const withoutUndefined = (
	value: Record<string, unknown>,
): Record<string, unknown> =>
	Object.fromEntries(
		Object.entries(value).filter(([, entry]) => entry !== undefined),
	);

const storedDate = z.object({
	data: z.object({ displayTime: z.string().nullish() }).optional(),
});

const storeEdtfDate = async (
	client: PermanentClient,
	path: string,
	date: string,
): Promise<void> => {
	const { data } = await client.stela({
		path,
		method: "PATCH",
		body: { displayTime: date },
		schema: storedDate,
	});
	if (data?.displayTime !== date) {
		throw new Error(
			`Permanent didn't store the date ${date}: it has ${data?.displayTime ?? "no EDTF date"}`,
		);
	}
};

const updateStelaRecordFields = async (
	client: PermanentClient,
	recordId: number,
	details: RecordDetails,
): Promise<void> => {
	const body = withoutUndefined({
		displayName: details.title,
		description: details.description,
		location:
			details.location === undefined
				? undefined
				: withoutUndefined({ ...details.location }),
	});
	if (Object.keys(body).length === 0) {
		return;
	}
	await client.stela({
		path: `/records/${recordId}`,
		method: "PATCH",
		body,
		schema: z.unknown(),
	});
};

interface BackEndRecordFields {
	altText?: string | undefined;
	displayDate?: string | undefined;
}

const updateBackEndRecordFields = async (
	client: PermanentClient,
	archiveId: number,
	recordId: number,
	fields: BackEndRecordFields,
): Promise<void> => {
	if (fields.altText === undefined && fields.displayDate === undefined) {
		return;
	}
	const current = await client.backEnd({
		path: "/record/get",
		query: { recordId, archiveId },
		schema: editableRecord,
	});
	await client.backEnd({
		path: "/record/update",
		method: "POST",
		body: {
			recordId,
			archiveId,
			displayName: current.displayName,
			description: current.description,
			displayDt: fields.displayDate ?? current.displayDT,
			displayEndDt: current.displayEndDT,
			publicDt: current.publicDT,
			note: current.note,
			locnId: current.locnId,
			altText: fields.altText ?? current.altText,
		},
		schema: z.unknown(),
	});
};

export const updateRecord = async (
	client: PermanentClient,
	archiveId: number,
	recordId: number,
	details: RecordDetails,
): Promise<void> => {
	const { date, altText } = details;
	await updateStelaRecordFields(client, recordId, details);
	await updateBackEndRecordFields(client, archiveId, recordId, {
		altText,
		displayDate: date === undefined ? undefined : edtfToDisplayDate(date),
	});
	if (date !== undefined) {
		await storeEdtfDate(client, `/records/${recordId}`, date);
	}
};

export const inArchive = async (
	client: PermanentClient,
	archive: ArchiveRef,
	work: () => Promise<void>,
): Promise<void> => {
	await client.withSessionLock(async () => {
		await client.legacy("/archive/change", [
			{
				ArchiveVO: {
					archiveId: archive.archiveId,
					archiveNbr: archive.archiveNbr,
				},
			},
		]);
		await work();
	});
};

export const addRecordKeywords = async (
	client: PermanentClient,
	archive: ArchiveRef,
	recordId: number,
	keywords: string[],
): Promise<void> => {
	if (keywords.length === 0) {
		return;
	}
	await inArchive(client, archive, async () => {
		await client.legacy(
			"/tag/post",
			keywords.map((name) => ({
				TagVO: { name },
				TagLinkVO: { refTable: "record", refId: recordId },
			})),
		);
	});
};

export const updateFolder = async (
	client: PermanentClient,
	archive: ArchiveRef,
	details: FolderDetails,
): Promise<void> => {
	const changes = withoutUndefined({
		displayName: details.name,
		description: details.description,
		thumbArchiveNbr: details.coverArchiveNbr,
		displayDT: details.date?.start,
		displayEndDT: details.date?.end,
	});
	const folder = withoutUndefined({
		folderId: details.folderId,
		archiveNbr: details.archiveNbr,
		folder_linkId: details.folderLinkId,
		displayName: details.name,
		description: details.description,
		thumbArchiveNbr: details.coverArchiveNbr,
		displayDT: details.date?.start,
		displayEndDT: details.date?.end,
	});
	await inArchive(client, archive, async () => {
		if (Object.keys(changes).length > 0) {
			await client.legacy("/folder/update", [{ FolderVO: folder }]);
		}
		if (details.sortByDate === true) {
			await client.legacy("/folder/sort", [
				{
					FolderVO: { folder_linkId: details.folderLinkId, sort: SORT_BY_DATE },
				},
			]);
		}
	});
	if (details.date !== undefined) {
		await storeEdtfDate(
			client,
			`/folders/${details.folderId}`,
			details.date.edtf,
		);
	}
};
