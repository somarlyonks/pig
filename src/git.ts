export {
	GIT_READONLY_FLAGS,
	GitError,
	gitEnvironment,
	runGit,
	streamGitStdout,
	type GitAuth,
	type GitResult,
	type GitRunOptions,
	type StreamGitOptions,
	type StreamGitResult,
} from "./git/exec.ts";
export {
	assertSafeGitRef,
	resetLocalGitConfig,
	revertWorkflowChanges,
	withGitAskpass,
	type WorkflowGuardResult,
} from "./git/safety.ts";
export {
	commitAll,
	headCommit,
	listChangedPaths,
	prepareRepository,
	pushBranch,
	repositoryUrl,
	resetSoftTo,
	type CommitOptions,
	type PrepareRepositoryOptions,
} from "./git/worktree.ts";
export {
	checkoutFromMirror,
	syncRepoMirror,
	withMirrorLock,
	type CheckoutFromMirrorOptions,
} from "./git/mirror.ts";
export {
	createDiffPageWindow,
	DiffTooLargeError,
	diffRange,
	diffScoped,
	type DiffPageWindow,
	type DiffPageWindowOptions,
	type ScopedDiffOptions,
	type ScopedDiffResult,
} from "./git/diff.ts";
export { branchSlug, sanitizeCommitMessage } from "./git-text.ts";
