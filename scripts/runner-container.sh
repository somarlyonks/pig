#!/usr/bin/env bash
# Build, run, and supervise a persistent PiG coding runner inside an Apple
# Container microVM on macOS (https://github.com/apple/container).
#
# Usage:
#   scripts/runner-container.sh init-env            # extract PIG_RUNNER_* from .env -> .env.runner
#   scripts/runner-container.sh build               # build pig-runner:latest from Dockerfile.runner
#   scripts/runner-container.sh run                 # run in foreground (used by launchd)
#   scripts/runner-container.sh run-sandbox         # run host control plane spawning per-brief microVM sandboxes
#   scripts/runner-container.sh start               # run detached (without launchd)
#   scripts/runner-container.sh stop                # stop the running container
#   scripts/runner-container.sh restart             # restart launchd agent or detached container
#   scripts/runner-container.sh status              # inspect container, volume, and launchd state
#   scripts/runner-container.sh logs [-f]           # view container or launchd logs
#   scripts/runner-container.sh shell               # open /bin/bash inside the running container
#   scripts/runner-container.sh install-launchd     # install & start macOS LaunchAgent (container mode)
#   scripts/runner-container.sh install-launchd-sandbox # install & start LaunchAgent in per-brief microVM sandbox mode
#   scripts/runner-container.sh uninstall-launchd   # unload & remove macOS LaunchAgent
#
# Tunable environment variables:
#   PIG_RUNNER_CPUS           CPU allocation for the microVM (default: 3)
#   PIG_RUNNER_MEMORY         Memory allocation for the microVM (default: 6G)
#   PIG_RUNNER_IMAGE          OCI image tag (default: pig-runner:latest)
#   PIG_RUNNER_CONTAINER_NAME Container name (default: pig-runner)
#   PIG_RUNNER_VOLUME_NAME    Named volume mounted at /data (default: pig-runner-data)
#   PIG_RUNNER_VOLUME_SIZE    Sparse volume max size on creation (default: 40G)
#   PIG_RUNNER_ENV_FILE       Runner-only env file (default: <repo>/.env.runner)
#   PIG_RUNNER_LAUNCHD_LABEL  LaunchAgent label (default: com.pig.runner.container)
#   PIG_RUNNER_APT_MIRROR     Optional Debian mirror base URL for build (e.g. http://mirrors.tuna.tsinghua.edu.cn)
#   PIG_RUNNER_NPM_REGISTRY   Optional npm registry URL for build (e.g. https://registry.npmmirror.com)
#   PIG_RUNNER_KEEP_BUILDER   Set to 1 to leave the buildkit VM running after build (default: 0)
set -euo pipefail

export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

IMAGE_NAME="${PIG_RUNNER_IMAGE:-pig-runner:latest}"
CONTAINER_NAME="${PIG_RUNNER_CONTAINER_NAME:-pig-runner}"
VOLUME_NAME="${PIG_RUNNER_VOLUME_NAME:-pig-runner-data}"
VOLUME_SIZE="${PIG_RUNNER_VOLUME_SIZE:-40G}"
CPUS="${PIG_RUNNER_CPUS:-3}"
MEMORY="${PIG_RUNNER_MEMORY:-6G}"
ENV_FILE="${PIG_RUNNER_ENV_FILE:-$REPO_ROOT/.env.runner}"
LAUNCHD_LABEL="${PIG_RUNNER_LAUNCHD_LABEL:-com.pig.runner.container}"
LAUNCHD_PLIST="$HOME/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"
HOST_WORKSPACE_ROOT="${PIG_RUNNER_HOST_WORKSPACE_ROOT:-$HOME/.pig-runner-workspaces}"
NODE_BIN="${PIG_RUNNER_NODE_BIN:-$(command -v node || true)}"
LOG_DIR="$HOME/Library/Logs"
STDOUT_LOG="$LOG_DIR/pig-runner-container.log"
STDERR_LOG="$LOG_DIR/pig-runner-container.err.log"

fail() {
	printf '✗ %s\n' "$1" >&2
	exit 1
}

step() {
	printf '==> %s\n' "$1"
}

usage() {
	awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
}

require_container_cli() {
	command -v container >/dev/null 2>&1 || fail "Apple container CLI not found in PATH (/usr/local/bin/container)"
}

ensure_container_system() {
	require_container_cli
	if container list >/dev/null 2>&1; then
		return 0
	fi
	step "Starting Apple container system services"
	if [ -t 0 ]; then
		container system start
	else
		container system start --disable-kernel-install
	fi
}

require_image() {
	if ! container image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
		fail "Image '$IMAGE_NAME' not found. Run: scripts/runner-container.sh build"
	fi
}

read_env_value() {
	local file="$1"
	local target_key="$2"
	local line key value
	while IFS= read -r line || [ -n "$line" ]; do
		line="${line%$'\r'}"
		line="${line#"${line%%[![:space:]]*}"}"
		case "$line" in
			"" | \#*) continue ;;
		esac
		key="${line%%=*}"
		key="${key#export }"
		if [ "$key" = "$target_key" ]; then
			value="${line#*=}"
			value="${value#\"}"
			value="${value%\"}"
			value="${value#\'}"
			value="${value%\'}"
			printf '%s' "$value"
			return 0
		fi
	done <"$file"
	return 1
}

validate_env_file() {
	[ -f "$ENV_FILE" ] || fail "Env file not found: $ENV_FILE (run: scripts/runner-container.sh init-env)"

	local line key
	while IFS= read -r line || [ -n "$line" ]; do
		line="${line%$'\r'}"
		line="${line#"${line%%[![:space:]]*}"}"
		case "$line" in
			"" | \#*) continue ;;
		esac
		key="${line%%=*}"
		key="${key#export }"
		case "$key" in
			PIG_GITHUB_* | PIG_WEBHOOK_* | PIG_ADMIN_* | PIG_ILINK_* | PIG_MODEL_GATEWAY | \
			ANTHROPIC_* | OPENAI_* | GEMINI_* | DEEPSEEK_* | OPENROUTER_* | AWS_* | GOOGLE_* | \
			GH_* | GITHUB_*)
				fail "Refusing to pass sensitive key '$key' into the runner container ($ENV_FILE)"
				;;
		esac
	done <"$ENV_FILE"

	local token workspace_root transport url repos
	token="$(read_env_value "$ENV_FILE" "PIG_RUNNER_TOKEN" || true)"
	[ -n "$token" ] || fail "PIG_RUNNER_TOKEN is empty in $ENV_FILE"

	workspace_root="$(read_env_value "$ENV_FILE" "PIG_RUNNER_WORKSPACE_ROOT" || true)"
	if [ -n "$workspace_root" ] && [[ "$workspace_root" != /data/* ]]; then
		fail "PIG_RUNNER_WORKSPACE_ROOT in $ENV_FILE must be omitted or under /data/ (got: $workspace_root)"
	fi

	url="$(read_env_value "$ENV_FILE" "PIG_RUNNER_URL" || true)"
	transport="$(read_env_value "$ENV_FILE" "PIG_RUNNER_TRANSPORT" || true)"
	transport="$(printf '%s' "$transport" | tr '[:upper:]' '[:lower:]')"
	if [ -z "$transport" ]; then
		if [ -n "$url" ]; then
			transport="outbound"
		else
			transport="inbound"
		fi
	fi

	if [ "$transport" = "outbound" ]; then
		[ -n "$url" ] || fail "PIG_RUNNER_URL is required for outbound mode in $ENV_FILE"
		repos="$(read_env_value "$ENV_FILE" "PIG_RUNNER_REPOS" || true)"
		[ -n "$repos" ] || fail "PIG_RUNNER_REPOS is required for outbound mode in $ENV_FILE"
	elif [ "$transport" != "inbound" ]; then
		fail "PIG_RUNNER_TRANSPORT must be 'outbound' or 'inbound' (got: $transport)"
	fi
}

ensure_volume() {
	if container volume inspect "$VOLUME_NAME" >/dev/null 2>&1; then
		return 0
	fi
	step "Creating persistent volume '$VOLUME_NAME' (max sparse size: $VOLUME_SIZE)"
	container volume create -s "$VOLUME_SIZE" "$VOLUME_NAME"
	step "Initializing /data directories for non-root node user"
	container run --rm \
		--user 0:0 \
		--volume "${VOLUME_NAME}:/data" \
		"$IMAGE_NAME" \
		sh -c 'mkdir -p /data/workspaces /data/home && chown node:node /data /data/workspaces /data/home'
}

build_run_args() {
	RUN_ARGS=(
		--name "$CONTAINER_NAME"
		--rm
		--init
		--cpus "$CPUS"
		--memory "$MEMORY"
		--cap-drop ALL
		--volume "${VOLUME_NAME}:/data"
		--env-file "$ENV_FILE"
	)

	local url transport port
	url="$(read_env_value "$ENV_FILE" "PIG_RUNNER_URL" || true)"
	transport="$(read_env_value "$ENV_FILE" "PIG_RUNNER_TRANSPORT" || true)"
	transport="$(printf '%s' "$transport" | tr '[:upper:]' '[:lower:]')"
	if [ -z "$transport" ] && [ -z "$url" ]; then
		transport="inbound"
	fi
	if [ "$transport" = "inbound" ]; then
		port="$(read_env_value "$ENV_FILE" "PIG_RUNNER_PORT" || true)"
		port="${port:-8790}"
		RUN_ARGS+=(--publish "127.0.0.1:${port}:${port}")
	fi
}

cmd_init_env() {
	if [ -f "$ENV_FILE" ]; then
		fail "$ENV_FILE already exists; edit it directly or remove it first"
	fi

	umask 077
	if [ -f "$REPO_ROOT/.env" ]; then
		step "Extracting PIG_RUNNER_* settings from .env into $ENV_FILE"
		{
			printf '# Extracted from .env by scripts/runner-container.sh init-env\n'
			printf '# Keep ONLY PIG_RUNNER_* settings here.\n'
			grep -E '^[[:space:]]*(export[[:space:]]+)?PIG_RUNNER_(TRANSPORT|URL|REPOS|TOKEN|PORT)=' "$REPO_ROOT/.env" \
				| sed -E 's/^[[:space:]]*export[[:space:]]+//' || true
		} >"$ENV_FILE"
		if ! grep -q '^PIG_RUNNER_TOKEN=' "$ENV_FILE"; then
			cp "$REPO_ROOT/.env.runner.example" "$ENV_FILE"
			chmod 600 "$ENV_FILE"
			printf 'No PIG_RUNNER_TOKEN found in .env; copied template to %s.\n' "$ENV_FILE"
			printf 'Please fill in PIG_RUNNER_URL, PIG_RUNNER_REPOS, and PIG_RUNNER_TOKEN.\n'
			return 0
		fi
		chmod 600 "$ENV_FILE"
		printf 'Created %s (mode 600). Review it before starting the runner.\n' "$ENV_FILE"
	else
		cp "$REPO_ROOT/.env.runner.example" "$ENV_FILE"
		chmod 600 "$ENV_FILE"
		printf 'Created %s from template (mode 600). Fill in PIG_RUNNER_* values.\n' "$ENV_FILE"
	fi
}

cmd_build() {
	ensure_container_system
	step "Building $IMAGE_NAME from Dockerfile.runner (${CPUS}C / ${MEMORY})"
	local build_args=()
	if [ -n "${PIG_RUNNER_APT_MIRROR:-}" ]; then
		build_args+=(--build-arg "APT_MIRROR=${PIG_RUNNER_APT_MIRROR}")
	fi
	if [ -n "${PIG_RUNNER_NPM_REGISTRY:-}" ]; then
		build_args+=(--build-arg "NPM_REGISTRY=${PIG_RUNNER_NPM_REGISTRY}")
	fi
	if [ "${PIG_RUNNER_KEEP_BUILDER:-0}" != "1" ]; then
		trap 'container builder stop >/dev/null 2>&1 || true' EXIT
	fi
	container build \
		--file "$REPO_ROOT/Dockerfile.runner" \
		--tag "$IMAGE_NAME" \
		--cpus "$CPUS" \
		--memory "$MEMORY" \
		${build_args[@]+"${build_args[@]}"} \
		"$REPO_ROOT"
}

cmd_run() {
	ensure_container_system
	require_image
	validate_env_file
	ensure_volume
	build_run_args

	container delete --force "$CONTAINER_NAME" >/dev/null 2>&1 || true

	local stopping=0
	cleanup() {
		stopping=1
		container stop --time 15 "$CONTAINER_NAME" >/dev/null 2>&1 || true
	}
	trap cleanup INT TERM

	step "Starting $CONTAINER_NAME in foreground (${CPUS}C / ${MEMORY}, volume: $VOLUME_NAME)"
	container run "${RUN_ARGS[@]}" "$IMAGE_NAME" &
	local child_pid=$!

	local status=0
	set +e
	wait "$child_pid"
	status=$?
	set -e

	if [ "$stopping" -eq 1 ]; then
		wait "$child_pid" 2>/dev/null || true
		exit 0
	fi
	exit "$status"
}

cmd_run_sandbox() {
	ensure_container_system
	require_image
	validate_env_file
	[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || fail "node binary not found; set PIG_RUNNER_NODE_BIN or add Node 24+ to PATH"
	[ -f "$REPO_ROOT/dist/runner/main.js" ] || fail "dist/runner/main.js not found; run npm run build first"

	mkdir -p "$HOST_WORKSPACE_ROOT"
	step "Starting host runner control plane with per-brief Apple Container sandboxes (image: $IMAGE_NAME, root: $HOST_WORKSPACE_ROOT)"
	exec env \
		PIG_RUNNER_SANDBOX="apple-container" \
		PIG_RUNNER_SANDBOX_IMAGE="$IMAGE_NAME" \
		PIG_RUNNER_WORKSPACE_ROOT="$HOST_WORKSPACE_ROOT" \
		"$NODE_BIN" --env-file="$ENV_FILE" "$REPO_ROOT/dist/runner/main.js"
}

cmd_start() {
	ensure_container_system
	require_image
	validate_env_file
	ensure_volume
	build_run_args

	if container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
		step "Stopping existing $CONTAINER_NAME"
		container stop --time 15 "$CONTAINER_NAME" >/dev/null 2>&1 || true
		container delete --force "$CONTAINER_NAME" >/dev/null 2>&1 || true
	fi

	step "Starting $CONTAINER_NAME detached (${CPUS}C / ${MEMORY}, volume: $VOLUME_NAME)"
	container run --detach "${RUN_ARGS[@]}" "$IMAGE_NAME"
}

cmd_stop() {
	require_container_cli
	if container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
		step "Stopping $CONTAINER_NAME"
		container stop --time 15 "$CONTAINER_NAME"
	else
		printf 'Container %s is not running.\n' "$CONTAINER_NAME"
	fi
}

cmd_restart() {
	local domain_target="gui/$(id -u)/${LAUNCHD_LABEL}"
	if launchctl print "$domain_target" >/dev/null 2>&1; then
		step "Restarting launchd agent $LAUNCHD_LABEL"
		launchctl kickstart -k "$domain_target"
	else
		cmd_start
	fi
}

cmd_status() {
	require_container_cli
	step "Apple container system"
	if container list >/dev/null 2>&1; then
		printf 'apiserver: responsive\n'
	else
		container system status || true
	fi

	step "Container ($CONTAINER_NAME)"
	if container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
		container list | awk -v name="$CONTAINER_NAME" 'NR == 1 || $1 == name'
	else
		printf 'not running\n'
	fi

	step "Active per-brief sandboxes (pig-sbx-*)"
	container list | awk 'NR == 1 || $1 ~ /^pig-sbx-/' || true

	step "Volume ($VOLUME_NAME)"
	if container volume inspect "$VOLUME_NAME" >/dev/null 2>&1; then
		container volume list | awk -v name="$VOLUME_NAME" 'NR == 1 || $1 == name'
	else
		printf 'not created yet\n'
	fi

	step "launchd ($LAUNCHD_LABEL)"
	if launchctl print "gui/$(id -u)/${LAUNCHD_LABEL}" >/dev/null 2>&1; then
		launchctl print "gui/$(id -u)/${LAUNCHD_LABEL}" | grep -E 'state =|pid =|last exit code =|path =' || true
	elif [ -f "$LAUNCHD_PLIST" ]; then
		printf 'plist exists (%s) but not loaded\n' "$LAUNCHD_PLIST"
	else
		printf 'not installed\n'
	fi
}

cmd_logs() {
	require_container_cli
	if container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
		if [ $# -gt 0 ]; then
			container logs "$@" "$CONTAINER_NAME"
		else
			container logs "$CONTAINER_NAME"
		fi
		return
	fi
	if [ -f "$STDOUT_LOG" ] || [ -f "$STDERR_LOG" ]; then
		if [ "${1:-}" = "-f" ] || [ "${1:-}" = "--follow" ]; then
			tail -f "$STDOUT_LOG" "$STDERR_LOG"
		else
			tail -n 100 "$STDOUT_LOG" "$STDERR_LOG"
		fi
	else
		fail "Container '$CONTAINER_NAME' is not running and no launchd logs exist yet"
	fi
}

cmd_shell() {
	require_container_cli
	container exec --interactive --tty "$CONTAINER_NAME" /bin/bash
}

xml_escape() {
	printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

cmd_install_launchd() {
	ensure_container_system
	require_image
	validate_env_file
	ensure_volume

	mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"

	local script_path="$REPO_ROOT/scripts/runner-container.sh"
	cat >"$LAUNCHD_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$(xml_escape "$LAUNCHD_LABEL")</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/bin/env</string>
		<string>bash</string>
		<string>$(xml_escape "$script_path")</string>
		<string>run</string>
	</array>
	<key>WorkingDirectory</key>
	<string>$(xml_escape "$REPO_ROOT")</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>PIG_RUNNER_CPUS</key>
		<string>$(xml_escape "$CPUS")</string>
		<key>PIG_RUNNER_MEMORY</key>
		<string>$(xml_escape "$MEMORY")</string>
		<key>PIG_RUNNER_IMAGE</key>
		<string>$(xml_escape "$IMAGE_NAME")</string>
		<key>PIG_RUNNER_CONTAINER_NAME</key>
		<string>$(xml_escape "$CONTAINER_NAME")</string>
		<key>PIG_RUNNER_VOLUME_NAME</key>
		<string>$(xml_escape "$VOLUME_NAME")</string>
		<key>PIG_RUNNER_VOLUME_SIZE</key>
		<string>$(xml_escape "$VOLUME_SIZE")</string>
		<key>PIG_RUNNER_ENV_FILE</key>
		<string>$(xml_escape "$ENV_FILE")</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>ExitTimeOut</key>
	<integer>30</integer>
	<key>StandardOutPath</key>
	<string>$(xml_escape "$STDOUT_LOG")</string>
	<key>StandardErrorPath</key>
	<string>$(xml_escape "$STDERR_LOG")</string>
</dict>
</plist>
EOF

	local domain="gui/$(id -u)"
	local target="${domain}/${LAUNCHD_LABEL}"
	step "Loading LaunchAgent $LAUNCHD_LABEL ($LAUNCHD_PLIST)"
	launchctl bootout "$target" >/dev/null 2>&1 || true
	launchctl bootstrap "$domain" "$LAUNCHD_PLIST"
	launchctl kickstart -k "$target"
	printf 'Installed and started %s.\n' "$LAUNCHD_LABEL"
	printf 'Logs: %s (stdout), %s (stderr)\n' "$STDOUT_LOG" "$STDERR_LOG"
}

cmd_install_launchd_sandbox() {
	ensure_container_system
	require_image
	validate_env_file
	[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || fail "node binary not found; ensure Node 24+ is in PATH"
	[ -f "$REPO_ROOT/dist/runner/main.js" ] || fail "dist/runner/main.js not found; run npm run build first"

	mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR" "$HOST_WORKSPACE_ROOT"
	# Stop any legacy monolithic runner container so only one runner connects per repo.
	if container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
		step "Stopping legacy container $CONTAINER_NAME"
		container stop --time 15 "$CONTAINER_NAME" >/dev/null 2>&1 || true
		container delete --force "$CONTAINER_NAME" >/dev/null 2>&1 || true
	fi

	local script_path="$REPO_ROOT/scripts/runner-container.sh"
	local node_dir
	node_dir="$(dirname "$NODE_BIN")"
	cat >"$LAUNCHD_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$(xml_escape "$LAUNCHD_LABEL")</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/bin/env</string>
		<string>bash</string>
		<string>$(xml_escape "$script_path")</string>
		<string>run-sandbox</string>
	</array>
	<key>WorkingDirectory</key>
	<string>$(xml_escape "$REPO_ROOT")</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>$(xml_escape "$node_dir"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>PIG_RUNNER_IMAGE</key>
		<string>$(xml_escape "$IMAGE_NAME")</string>
		<key>PIG_RUNNER_ENV_FILE</key>
		<string>$(xml_escape "$ENV_FILE")</string>
		<key>PIG_RUNNER_HOST_WORKSPACE_ROOT</key>
		<string>$(xml_escape "$HOST_WORKSPACE_ROOT")</string>
		<key>PIG_RUNNER_NODE_BIN</key>
		<string>$(xml_escape "$NODE_BIN")</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>ExitTimeOut</key>
	<integer>30</integer>
	<key>StandardOutPath</key>
	<string>$(xml_escape "$STDOUT_LOG")</string>
	<key>StandardErrorPath</key>
	<string>$(xml_escape "$STDERR_LOG")</string>
</dict>
</plist>
EOF

	local domain="gui/$(id -u)"
	local target="${domain}/${LAUNCHD_LABEL}"
	step "Loading LaunchAgent $LAUNCHD_LABEL in per-brief microVM sandbox mode ($LAUNCHD_PLIST)"
	launchctl bootout "$target" >/dev/null 2>&1 || true
	launchctl bootstrap "$domain" "$LAUNCHD_PLIST"
	launchctl kickstart -k "$target"
	printf 'Installed and started %s (per-brief microVM sandbox mode).\n' "$LAUNCHD_LABEL"
	printf 'Logs: %s (stdout), %s (stderr)\n' "$STDOUT_LOG" "$STDERR_LOG"
}

cmd_uninstall_launchd() {
	local target="gui/$(id -u)/${LAUNCHD_LABEL}"
	step "Unloading LaunchAgent $LAUNCHD_LABEL"
	launchctl bootout "$target" >/dev/null 2>&1 || true
	if command -v container >/dev/null 2>&1; then
		container stop --time 15 "$CONTAINER_NAME" >/dev/null 2>&1 || true
	fi
	rm -f "$LAUNCHD_PLIST"
	printf 'Removed %s.\n' "$LAUNCHD_PLIST"
}

command_name="${1:-}"
[ -n "$command_name" ] || { usage; exit 64; }
shift

case "$command_name" in
	init-env) cmd_init_env "$@" ;;
	build) cmd_build "$@" ;;
	run) cmd_run "$@" ;;
	run-sandbox) cmd_run_sandbox "$@" ;;
	start) cmd_start "$@" ;;
	stop) cmd_stop "$@" ;;
	restart) cmd_restart "$@" ;;
	status) cmd_status "$@" ;;
	logs) cmd_logs "$@" ;;
	shell) cmd_shell "$@" ;;
	install-launchd) cmd_install_launchd "$@" ;;
	install-launchd-sandbox) cmd_install_launchd_sandbox "$@" ;;
	uninstall-launchd) cmd_uninstall_launchd "$@" ;;
	-h | --help | help) usage ;;
	*)
		printf 'Unknown command: %s\n\n' "$command_name" >&2
		usage >&2
		exit 64
		;;
esac
