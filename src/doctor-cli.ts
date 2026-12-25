import { loadConfig } from "./config.ts";
import { createModelRuntime } from "./durable/models.ts";
import { resolveInstallationId } from "./dispatch/admit.ts";
import { createGitHubClients } from "./github/app.ts";
import { createLogger } from "./logger.ts";
import { isRepositoryName, repoKey } from "./repositories.ts";
import { failedChecks, formatChecks, runDoctor } from "./doctor.ts";
import { errorMessage } from "./error-text.ts";

async function main(): Promise<void> {
	const arguments_ = process.argv
		.slice(2)
		.map((argument) => argument.trim())
		.filter((argument) => argument !== "");
	const invalid = arguments_.filter((argument) => !isRepositoryName(argument));
	if (invalid.length > 0) {
		process.stderr.write(
			`✗ repository argument must be owner/name: ${invalid.join(", ")}\n`,
		);
		process.exit(1);
	}
	const repos = [...new Set(arguments_.map((argument) => repoKey(argument)))];

	let config;
	try {
		config = loadConfig();
	} catch (error) {
		process.stderr.write(
			`✗ config: ${errorMessage(error)}\n`,
		);
		process.exit(1);
	}

	const logger = createLogger("error");
	const clients = createGitHubClients(config, logger);
	const checks = await runDoctor({
		config,
		app: clients.app,
		models: createModelRuntime(config.modelGateway),
		repos,
		installation: resolveInstallationId,
		client: (installationId) => clients.installation(installationId),
	});
	process.stdout.write(`${formatChecks(checks)}\n`);
	if (repos.length === 0) {
		process.stdout.write(
			"\nPass a repository to check installation permissions: npm run doctor -- owner/name\n",
		);
	}
	const failures = failedChecks(checks);
	process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
	process.stderr.write(
		`✗ doctor crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
	);
	process.exit(1);
});
