import { lacksUtcOffset } from "./edtf.ts";
import type { DescriptionPlan } from "../describe/plan.ts";
import type { StoryManifest } from "../manifest/schema.ts";

interface TimeZoneNote {
	timeZoneNote?: string;
}

export const timeZoneNote = (
	dates: Array<string | undefined>,
): TimeZoneNote => {
	const { length: count } = dates.filter(lacksUtcOffset);
	return count === 0
		? {}
		: {
				timeZoneNote: `${count} date(s) have a time but no UTC offset, so Permanent will read them as UTC and may show the wrong time. Add the offset scan_photos gave, or ask the member for the time zone (2024-06-01T18:30:00-05:00).`,
			};
};

export const manifestTimeZoneNote = ({
	event,
	stories,
}: StoryManifest): TimeZoneNote =>
	timeZoneNote([
		event.date,
		...stories.flatMap((story) => story.items.map((item) => item.date)),
	]);

export const planTimeZoneNote = ({ entries }: DescriptionPlan): TimeZoneNote =>
	timeZoneNote(entries.map((entry) => entry.date));
