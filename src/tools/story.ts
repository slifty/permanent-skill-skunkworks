import { isAbsolute } from "node:path";
import { z } from "zod";
import { isSupportedEdtf } from "../dates/edtf.ts";
import { manifestTimeZoneNote, timeZoneNote } from "../dates/time-zone-note.ts";
import { readManifest } from "../manifest/file.ts";
import { findArchive, getFolderContents } from "../permanent/folders.ts";
import {
	addRecordKeywords,
	updateFolder,
	updateRecord,
} from "../permanent/metadata.ts";
import { applyStoryManifest } from "../stories/apply-manifest.ts";
import { jsonResult } from "./result.ts";
import type { UploadToolOptions } from "./upload.ts";
import type { PermanentClient } from "../permanent/api.ts";
import type { StoryProgress } from "../stories/progress.ts";
import type { UploadLedger } from "../uploads/ledger.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const APPLY_BUDGET_MILLISECONDS = 100_000;
const MAX_LATITUDE = 90;
const MAX_LONGITUDE = 180;

const id = z.number().int().positive();

const place = z.object({
	name: z.string().optional(),
	latitude: z.number().min(-MAX_LATITUDE).max(MAX_LATITUDE).optional(),
	longitude: z.number().min(-MAX_LONGITUDE).max(MAX_LONGITUDE).optional(),
});

export interface StoryToolDependencies {
	client: PermanentClient;
	ledger: UploadLedger;
	progress: StoryProgress;
	applyBudgetMilliseconds?: number | undefined;
	uploadOptions?: UploadToolOptions | undefined;
}

export const registerStoryTools = (
	server: McpServer,
	{
		client,
		ledger,
		progress,
		applyBudgetMilliseconds,
		uploadOptions,
	}: StoryToolDependencies,
): void => {
	server.registerTool(
		"apply_story_manifest",
		{
			title: "Put a story manifest on Permanent",
			description:
				"Put an approved story manifest on Permanent. Follow the put-story-on-permanent skill, which covers choosing the archive, confirming, and sharing afterwards. Creates a folder for the event inside parentFolderId and a folder per story inside it, uploads each story's files, sets titles, descriptions, dates, locations, alt text and keywords, then sets each story's narrative, cover and date order. Safe to call again: finished work is skipped, and edits made to the manifest since the last call are applied. Works for a limited time per call; if `done` is false, call again. It makes no share link or public copy, but anything put in a public folder is visible to everyone at once, so pass allowPublic only after the member has explicitly agreed to that. `sharing` says who the member wants to see it, `not_asked` if you still need to ask, or `already_public` if it went into a public folder.",
			inputSchema: {
				archiveId: id,
				parentFolderId: id.describe(
					"Where the event folder goes, normally the archive's My Files folder",
				),
				manifestPath: z.string().refine(isAbsolute, {
					error: "Use an absolute path on this computer",
				}),
				allowPublic: z.boolean().default(false),
			},
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: true,
			},
		},
		async ({ archiveId, parentFolderId, manifestPath, allowPublic }) =>
			jsonResult({
				...(await applyStoryManifest({
					client,
					ledger,
					progress,
					archiveId,
					parentFolderId,
					manifestPath,
					allowPublic,
					deadline:
						Date.now() + (applyBudgetMilliseconds ?? APPLY_BUDGET_MILLISECONDS),
					processingPollMilliseconds: uploadOptions?.pollIntervalMilliseconds,
				})),
				...manifestTimeZoneNote(await readManifest(manifestPath)),
			}),
	);

	server.registerTool(
		"set_record_details",
		{
			title: "Describe a Permanent file",
			description:
				"Set a file's title, description, date (EDTF), location, alt text and keywords on Permanent. Only the fields you pass change. Keywords are added, not replaced.",
			inputSchema: {
				archiveId: id,
				recordId: id,
				title: z.string().min(1).optional(),
				description: z.string().optional(),
				date: z
					.string()
					.refine(isSupportedEdtf, { error: "Not a supported EDTF date" })
					.optional()
					.describe(
						"Give a time its UTC offset ('2024-06-01T18:30:00-05:00'); without one, Permanent reads it as UTC.",
					),
				location: place.optional(),
				altText: z.string().optional(),
				keywords: z.array(z.string().min(1)).optional(),
			},
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: true,
				openWorldHint: true,
			},
		},
		async ({ archiveId, recordId, keywords, ...details }) => {
			await updateRecord(client, archiveId, recordId, details);
			if (keywords !== undefined && keywords.length > 0) {
				await addRecordKeywords(
					client,
					await findArchive(client, archiveId),
					recordId,
					keywords,
				);
			}
			return jsonResult({
				updated: true,
				recordId,
				...timeZoneNote([details.date]),
			});
		},
	);

	server.registerTool(
		"set_folder_details",
		{
			title: "Present a Permanent folder",
			description:
				"Set a folder's description (the story's narrative) and cover image, and sort it by date so items appear in the order of their dates.",
			inputSchema: {
				archiveId: id,
				folderId: id,
				description: z.string().optional(),
				coverRecordId: id
					.optional()
					.describe("A file in this folder to use as its cover"),
				sortByDate: z.boolean().default(true),
			},
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: true,
				openWorldHint: true,
			},
		},
		async ({ archiveId, folderId, description, coverRecordId, sortByDate }) => {
			const folder = await getFolderContents(client, archiveId, folderId);
			const cover = folder.records.find(
				(record) => record.recordId === coverRecordId,
			);
			if (coverRecordId !== undefined && cover?.archiveNbr === undefined) {
				throw new Error(`File ${coverRecordId} is not in this folder.`);
			}
			await updateFolder(client, await findArchive(client, archiveId), {
				folderId: folder.folderId,
				folderLinkId: folder.folderLinkId,
				archiveNbr: folder.archiveNbr,
				description,
				coverArchiveNbr: cover?.archiveNbr,
				sortByDate,
			});
			return jsonResult({ updated: true, folderId });
		},
	);
};
