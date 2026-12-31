import type { CancelScope, JobOutcome, OrchestrationContext } from "../context.ts";
import type { ControlJobRequest } from "../types.ts";

const HELP_TEXT = `### PiG — Pi-durable In GitHub

Mention me in an issue or PR comment. \`/pig\` works as an alias for \`@pig\`.

Recent jobs are not shown here; read them from the operator console or the admin API.

- \`@pig fix <instructions>\` — make the change and open a PR, or update the PR this comment is on.
- \`@pig review [focus]\` — review the pull request. Focus is optional extra context.
- \`@pig cancel\` — cancel queued and running jobs for this issue or pull request.
- \`@pig help\` — show this message.

A plain comment such as \`@pig add tests for the parser\` is treated as a \`fix\` request. Only users with write access can start jobs. Repository behavior can be tuned in a \`.pig.yml\` file on the default branch.`;

export async function runControlJob(ctx: OrchestrationContext): Promise<JobOutcome> {
	const request = ctx.request as ControlJobRequest;
	let comment: string;
	switch (request.action) {
		case "help":
			comment = HELP_TEXT;
			break;
		case "cancel": {
			const scope: CancelScope =
				request.source.type === "issue" || request.source.type === "pull_request"
					? { type: request.source.type, number: request.source.number }
					: { type: "repository" };
			const counts = await ctx.cancelRepositoryJobs(scope);
			const scopeLabel = scope.type === "repository" ? "" : ` for #${scope.number}`;
			comment = `### Cancellation requested\n\nCancelled ${counts.cancelled} job${counts.cancelled === 1 ? "" : "s"}${scopeLabel}. ${
				counts.running > 0
					? `${counts.running} running job${counts.running === 1 ? " is" : "s are"} stopping now.`
					: "No jobs were running."
			}`;
			break;
		}
		case "notice":
			comment = request.message ?? "PiG could not understand that command. Try `@pig help`.";
			break;
	}
	const summary =
		request.action === "cancel" ? "Cancellation requested" : `Control command: ${request.action}`;
	return {
		comment,
		summary,
		result: { action: request.action },
	};
}
