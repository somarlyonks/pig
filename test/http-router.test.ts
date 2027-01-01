import { test } from "node:test";
import assert from "node:assert/strict";
import { createFetchRouter } from "../src/http-router.ts";
import { handleRepoDoRequest, type RepoDoRuntime } from "../src/cloudflare/repo-do-http.ts";
import { json } from "../src/http-api.ts";
import type { JobDetail, JobSummary } from "../src/jobs/read-model.ts";

function fakeSummary(): JobSummary {
	return {
		id: "job-1",
		kind: "work",
		origin: "github",
		status: "queued",
		attempts: 1,
		maxAttempts: 2,
		createdAt: 1000,
		summary: "",
		error: null,
	};
}

function fakeDetail(): JobDetail {
	return {
		job: fakeSummary(),
		repo: "acme/app",
		request: {
			kind: "control",
			action: "help",
			message: null,
			origin: "github",
			actor: "alice",
			source: { type: "issue", number: 1, title: null },
			trigger: {
				commentId: null,
				commentBody: null,
				commentAuthor: null,
				reviewComment: null,
			},
			receivedAt: 1000,
		},
		events: ["admitted"],
		progressCommentId: null,
		reply: null,
		result: {},
	};
}

function fakeRepoRuntime(overrides: Partial<RepoDoRuntime> = {}): RepoDoRuntime {
	return {
		admit: async () => ({ status: 202, body: { ok: true, jobId: "job-1" } }),
		admitPlanned: async () => ({ status: 202, body: { ok: true, jobId: "job-1" } }),
		dispatch: async () => ({ status: 202, body: { ok: true, jobId: "job-1" } }),
		getJobByCommandKey: async (key) => (key === "dispatch:k1" ? fakeDetail() : null),
		listJobs: async () => [fakeSummary()],
		getJob: async (id, repo) => (id === "job-1" && repo === "acme/app" ? fakeDetail() : null),
		activeJobs: async () => 2,
		...overrides,
	};
}

test("createFetchRouter matches exact, parameterized, and prefix routes with automatic 405 and 404", async () => {
	const router = createFetchRouter([
		{
			path: "/healthz",
			methods: ["GET"],
			handler: () => json({ ok: true }),
		},
		{
			path: "/api/jobs/:id",
			methods: ["GET"],
			handler: ({ params }) => json({ id: params.id }),
		},
		{
			path: "/api/proxy/",
			prefix: true,
			handler: ({ request, url }) => json({ method: request.method, pathname: url.pathname }),
		},
	]);

	const health = await router(new Request("https://pig.example/healthz"));
	assert.equal(health.status, 200);
	assert.deepEqual(await health.json(), { ok: true });

	const wrongMethod = await router(new Request("https://pig.example/healthz", { method: "POST" }));
	assert.equal(wrongMethod.status, 405);
	assert.deepEqual(await wrongMethod.json(), { error: "method not allowed" });

	const job = await router(new Request("https://pig.example/api/jobs/42"));
	assert.equal(job.status, 200);
	assert.deepEqual(await job.json(), { id: "42" });

	const jobWrongMethod = await router(
		new Request("https://pig.example/api/jobs/42", { method: "DELETE" }),
	);
	assert.equal(jobWrongMethod.status, 405);

	const emptyParam = await router(new Request("https://pig.example/api/jobs/"));
	assert.equal(emptyParam.status, 404);

	const prefixPost = await router(
		new Request("https://pig.example/api/proxy/openai/v1/responses", { method: "POST" }),
	);
	assert.equal(prefixPost.status, 200);
	assert.deepEqual(await prefixPost.json(), {
		method: "POST",
		pathname: "/api/proxy/openai/v1/responses",
	});

	const missing = await router(new Request("https://pig.example/unknown"));
	assert.equal(missing.status, 404);
	assert.deepEqual(await missing.json(), { error: "not found" });
});

test("handleRepoDoRequest dispatches all internal routes and handles 404 and 500", async () => {
	let connectCalled = 0;
	let completeCalled = 0;
	const deps = {
		runtime: fakeRepoRuntime(),
		onRunnerConnect: () => {
			connectCalled += 1;
			return json({ connected: true });
		},
		onRunnerComplete: () => {
			completeCalled += 1;
			return json({ ok: true });
		},
	};

	const connect = await handleRepoDoRequest(new Request("https://pig-do/runner/connect"), deps);
	assert.equal(connect.status, 200);
	assert.equal(connectCalled, 1);

	const complete = await handleRepoDoRequest(
		new Request("https://pig-do/runner/complete", { method: "POST", body: "{}" }),
		deps,
	);
	assert.equal(complete.status, 200);
	assert.equal(completeCalled, 1);

	const admit = await handleRepoDoRequest(
		new Request("https://pig-do/admit", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ event: "issue_comment", deliveryId: "d1", payload: {} }),
		}),
		deps,
	);
	assert.equal(admit.status, 202);

	const dispatch = await handleRepoDoRequest(
		new Request("https://pig-do/dispatch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ capability: "pig.work" }),
		}),
		deps,
	);
	assert.equal(dispatch.status, 202);

	const missingKey = await handleRepoDoRequest(new Request("https://pig-do/job-key"), deps);
	assert.equal(missingKey.status, 400);

	const foundKey = await handleRepoDoRequest(new Request("https://pig-do/job-key?key=k1"), deps);
	assert.equal(foundKey.status, 200);

	const missingKeyResult = await handleRepoDoRequest(
		new Request("https://pig-do/job-key?key=other"),
		deps,
	);
	assert.equal(missingKeyResult.status, 404);

	const missingRepo = await handleRepoDoRequest(new Request("https://pig-do/jobs"), deps);
	assert.equal(missingRepo.status, 400);

	const jobs = await handleRepoDoRequest(
		new Request("https://pig-do/jobs?repo=acme/app&limit=10"),
		deps,
	);
	assert.equal(jobs.status, 200);
	assert.equal(((await jobs.json()) as { jobs: JobSummary[] }).jobs.length, 1);

	const missingJobParams = await handleRepoDoRequest(
		new Request("https://pig-do/job?repo=acme/app"),
		deps,
	);
	assert.equal(missingJobParams.status, 400);

	const job = await handleRepoDoRequest(
		new Request("https://pig-do/job?repo=acme/app&id=job-1"),
		deps,
	);
	assert.equal(job.status, 200);

	const missingJob = await handleRepoDoRequest(
		new Request("https://pig-do/job?repo=acme/app&id=nope"),
		deps,
	);
	assert.equal(missingJob.status, 404);

	const health = await handleRepoDoRequest(new Request("https://pig-do/health"), deps);
	assert.equal(health.status, 200);
	assert.deepEqual(await health.json(), { ok: true, activeJobs: 2 });

	const notFound = await handleRepoDoRequest(
		new Request("https://pig-do/health", { method: "POST" }),
		deps,
	);
	assert.equal(notFound.status, 404);

	const failure = await handleRepoDoRequest(new Request("https://pig-do/health"), {
		...deps,
		runtime: fakeRepoRuntime({
			activeJobs: async () => {
				throw new Error("storage offline");
			},
		}),
	});
	assert.equal(failure.status, 500);
	assert.deepEqual(await failure.json(), { error: "storage offline" });

	const uninitialized = await handleRepoDoRequest(new Request("https://pig-do/health"), {
		...deps,
		runtime: () => {
			throw new Error("PiG runtime is not initialized");
		},
	});
	assert.equal(uninitialized.status, 500);
	assert.deepEqual(await uninitialized.json(), { error: "PiG runtime is not initialized" });
});
