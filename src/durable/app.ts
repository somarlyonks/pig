import { createGitHubClients } from "../github/app.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { collectSecretsFromEnv, SecretMasker } from "../secrets.ts";
import { createLocalBriefRunner } from "./local-brief.ts";
import { createLocalWorkspace } from "./local-workspace.ts";
import { createModelRuntime } from "./models.ts";
import { createPigRuntime } from "./runtime.ts";
import type { PigApp } from "./runtime-types.ts";
import { createReviewTools, createWorkTools } from "./tools.ts";
import { resolveWebToolsOptions } from "./web-tools.ts";

export async function openPigApp(
	config: AppConfig,
	logger: Logger,
): Promise<PigApp> {
	const clients = createGitHubClients(config, logger);
	const storage = await openNodeSqliteStorage(
		config.databasePath,
		config.tablePrefix === "" ? {} : { prefix: config.tablePrefix },
	);
	const secrets = new SecretMasker(collectSecretsFromEnv(process.env));
	secrets.addMany([
		config.webhookSecret,
		config.adminToken,
		config.deepseekApiKey,
		config.exaApiKey,
		config.modelGateway?.apiKey,
		...config.privateKey.split(/\r?\n/).filter((line) => !line.startsWith("-----")),
	]);
	const webTools = resolveWebToolsOptions(config);

	return createPigRuntime({
		config,
		logger,
		clients,
		storage,
		models: createModelRuntime(config.modelGateway),
		codingHost: {
			kind: "local",
			workspaceFactory: (options) => createLocalWorkspace(options),
			toolExtensions: {
				work: createWorkTools({ webTools, secrets }),
				review: createReviewTools({ webTools, secrets }),
			},
			briefRunnerFactory: createLocalBriefRunner,
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? config.workspaceRoot }),
		},
	});
}
