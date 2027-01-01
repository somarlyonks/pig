import type { ReviewFinding, ReviewResult } from "../../../agent/contract.ts";
import {
	isSafeRepositoryPath,
	isValidReviewLocation,
	type DiffIndex,
} from "../../../diff.ts";
import type { ReviewBriefChangedFile } from "../../../durable/runner-brief.ts";

export function formatDiffSummary(changedFiles: ReviewBriefChangedFile[]): string {
	const totalAdditions = changedFiles.reduce((sum, file) => sum + file.additions, 0);
	const totalDeletions = changedFiles.reduce((sum, file) => sum + file.deletions, 0);
	return `${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"}, +${totalAdditions}/-${totalDeletions}`;
}

export interface NormalizedFindings {
	inline: ReviewFinding[];
	demoted: { finding: ReviewFinding; reason: string }[];
}

export interface ReviewCommentPayload {
	path: string;
	line: number;
	side: "LEFT" | "RIGHT";
	body: string;
}

function normalizePath(path: string, knownPaths: Set<string>): string | null {
	const trimmed = path.trim();
	if (knownPaths.has(trimmed)) return trimmed;
	const withoutPrefix = trimmed.replace(/^[ab]\//, "");
	return knownPaths.has(withoutPrefix) ? withoutPrefix : null;
}

export function normalizeFindings(
	result: ReviewResult,
	diffIndex: DiffIndex,
	maxFindings: number,
): NormalizedFindings {
	const knownPaths = new Set(diffIndex.files.keys());
	const inline: ReviewFinding[] = [];
	const demoted: { finding: ReviewFinding; reason: string }[] = [];
	const seen = new Set<string>();

	for (const finding of result.findings) {
		const normalizedPath = normalizePath(finding.path, knownPaths);
		if (!normalizedPath || !isSafeRepositoryPath(normalizedPath)) {
			demoted.push({ finding, reason: "file is not part of this diff" });
			continue;
		}
		if (!isValidReviewLocation(diffIndex, normalizedPath, finding.line, finding.side)) {
			demoted.push({
				finding: { ...finding, path: normalizedPath },
				reason: `line ${finding.line} is not in the diff`,
			});
			continue;
		}
		const normalized = {
			...finding,
			path: normalizedPath,
			body: finding.body.trim().slice(0, 5000),
		};
		if (!normalized.body) {
			demoted.push({ finding: normalized, reason: "empty comment body" });
			continue;
		}
		const key = `${normalized.path}:${normalized.side}:${normalized.line}:${normalized.body}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (inline.length >= maxFindings) {
			demoted.push({
				finding: normalized,
				reason: `inline finding limit (${maxFindings}) reached`,
			});
			continue;
		}
		inline.push(normalized);
	}

	return { inline, demoted };
}

export function severityLabel(severity: ReviewFinding["severity"]): string {
	switch (severity) {
		case "blocker":
			return "Blocker";
		case "issue":
			return "Issue";
		case "nit":
			return "Nit";
	}
}

export function decideReviewEvent(
	result: ReviewResult,
	findings: ReviewFinding[],
	policy: "blocker" | "any" | "never",
	allowApprove: boolean,
): "APPROVE" | "COMMENT" | "REQUEST_CHANGES" {
	const hasBlocker = findings.some((finding) => finding.severity === "blocker");
	if (policy === "any" && findings.length > 0) return "REQUEST_CHANGES";
	if (policy === "blocker" && hasBlocker) return "REQUEST_CHANGES";
	if (result.verdict === "approve" && findings.length === 0 && allowApprove) return "APPROVE";
	return "COMMENT";
}

export function buildReviewBody(
	summary: string,
	findings: ReviewFinding[],
	demoted: { finding: ReviewFinding; reason: string }[],
	headSha: string,
): string {
	const counts = {
		blocker: findings.filter((finding) => finding.severity === "blocker").length,
		issue: findings.filter((finding) => finding.severity === "issue").length,
		nit: findings.filter((finding) => finding.severity === "nit").length,
	};
	const countLine =
		findings.length === 0
			? "**Findings:** none."
			: `**Findings:** ${counts.blocker} blocker${counts.blocker === 1 ? "" : "s"}, ${counts.issue} issue${counts.issue === 1 ? "" : "s"}, ${counts.nit} nit${counts.nit === 1 ? "" : "s"}.`;

	const sections = [
		"### PiG review",
		"",
		summary || "PiG reviewed this pull request.",
		"",
		countLine,
	];

	if (demoted.length > 0) {
		sections.push("", "#### Findings not posted inline", "");
		for (const entry of demoted.slice(0, 20)) {
			const finding = entry.finding;
			const body = finding.body.split("\n")[0]?.slice(0, 500) ?? "";
			sections.push(
				`- \`${finding.path}:${finding.line}\` (${severityLabel(finding.severity)}; ${entry.reason}) — ${body}`,
			);
		}
		if (demoted.length > 20) {
			sections.push(`- …and ${demoted.length - 20} more.`);
		}
	}

	sections.push("", "---", `<sub>Reviewed commit \`${headSha.slice(0, 10)}\`.</sub>`);
	return sections.join("\n").slice(0, 60_000);
}

export function commentsForReview(findings: ReviewFinding[]): ReviewCommentPayload[] {
	return findings.map((finding) => ({
		path: finding.path,
		line: finding.line,
		side: finding.side,
		body: `**${severityLabel(finding.severity)}**\n\n${finding.body}`,
	}));
}

export function formatFallbackReviewBody(body: string, findings: ReviewFinding[]): string {
	const fallbackSections = findings.map(
		(finding) =>
			`#### \`${finding.path}:${finding.line}\` (${severityLabel(finding.severity)})\n\n${finding.body}`,
	);
	return `${body}\n\n### Inline findings\n\n${fallbackSections.join("\n\n")}`;
}
