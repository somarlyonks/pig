
export type ParsedCommand =
	| { kind: "help" }
	| { kind: "cancel" }
	| { kind: "review"; focus: string | null }
	| { kind: "work"; instructions: string }
	| { kind: "intent"; text: string }
	| { kind: "invalid"; message: string };

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * GitHub never renders `@<slug>` as a mention: the account is `<slug>[bot]`,
 * and its markdown tokenizer rejects the brackets. People still write
 * `@<slug>[bot]` to be explicit, so both forms reach the parser and the
 * trailing `[bot]` is consumed instead of becoming the command word.
 */
export function findMention(body: string, appSlug: string): { index: number; length: number } | null {
	const pattern = new RegExp(
		`(?:^|\\s)(?:@|/)${escapeRegExp(appSlug)}(?:\\[bot\\])?(?![\\w-])`,
		"i",
	);
	const match = pattern.exec(body);
	if (!match) return null;
	return { index: match.index, length: match[0].length };
}

export function parseMentionCommand(body: string, appSlug: string): ParsedCommand | null {
	const mention = findMention(body, appSlug);
	if (!mention) return null;
	const rest = body.slice(mention.index + mention.length).trim();
	if (rest === "") {
		return { kind: "help" };
	}

	const firstWord = rest.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
	switch (firstWord) {
		case "help":
			return { kind: "help" };
		case "cancel":
		case "stop":
			return { kind: "cancel" };
		case "review": {
			const focus = rest.slice(firstWord.length).trim();
			return { kind: "review", focus: focus || null };
		}
		case "fix":
		case "implement":
		case "code": {
			const instructions = rest.slice(firstWord.length).trim();
			if (!instructions) {
				return {
					kind: "invalid",
					message: "Tell me what to change after `@pig fix`, for example `@pig fix the failing tests`.",
				};
			}
			return { kind: "work", instructions };
		}
		default:
			// Natural language: the intent is resolved with a model inside the job,
			// after admission, so the command key stays stable and the decision is
			// made once.
			return { kind: "intent", text: rest };
	}
}
