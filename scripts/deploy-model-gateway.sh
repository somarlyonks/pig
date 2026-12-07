#!/usr/bin/env bash
# Points the deployed PiG Worker at an OpenAI-compatible model gateway.
#
# The model is selected by the PIG_MODEL Worker var in wrangler.jsonc, not by a
# secret: Cloudflare refuses a secret whose name is already a var. The gateway
# declaration holds the apiKey, so it stays a secret.
#
#   scripts/deploy-model-gateway.sh --dry-run     # validate only, touch nothing
#   scripts/deploy-model-gateway.sh               # set the secret, update the var, deploy
#   scripts/deploy-model-gateway.sh --rollback    # back to a direct provider model
#
# Required:
#   PIG_MODEL_GATEWAY_BASE_URL     OpenAI-compatible base URL, e.g. https://gateway.example/v1
#   PIG_MODEL_GATEWAY_API_KEY      bearer key sent to that endpoint
#                                  (or PIG_MODEL_GATEWAY_API_KEY_FILE holding it)
#
# Optional:
#   PIG_MODEL_GATEWAY_MODELS       JSON array of model ids to declare; defaults to
#                                  the single model PIG_MODEL selects
#   PIG_MODEL                      model to select; defaults to gateway/<first id>
#   SKIP_PROBE=1                   skip the GET <base>/models reachability probe
#   CONFIRM=yes                    required to run --rollback
set -euo pipefail

cd "$(dirname "$0")/.."

GATEWAY_PROVIDER="gateway"
# A deploy deletes every Worker var missing from wrangler.jsonc. These carry the
# live deployment's behavior, so the script refuses to deploy without them.
REQUIRED_VARS="PIG_APP_SLUG PIG_TABLE_PREFIX PIG_ALLOWED_ACTORS PIG_RUNNER_TRANSPORT PIG_MODEL"
MODE="apply"
PROBE=1

for argument in "$@"; do
	case "$argument" in
		--dry-run) MODE="dry-run" ;;
		--rollback) MODE="rollback" ;;
		--no-probe) PROBE=0 ;;
		-h | --help)
			awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
			exit 0
			;;
		*)
			printf 'unknown argument: %s\n' "$argument" >&2
			exit 64
			;;
	esac
done

fail() {
	printf '✗ %s\n' "$1" >&2
	exit 1
}

step() {
	printf '\n==> %s\n' "$1"
}

LISTING=$(mktemp)
trap 'rm -f "$LISTING"' EXIT

mask_key() {
	local key="$1"
	if [ ${#key} -le 8 ]; then
		printf '****'
	else
		printf '%s…%s' "${key:0:6}" "${key: -2}"
	fi
}

resolve_api_key() {
	if [ -n "${PIG_MODEL_GATEWAY_API_KEY:-}" ]; then
		printf '%s' "$PIG_MODEL_GATEWAY_API_KEY"
		return
	fi
	local file="${PIG_MODEL_GATEWAY_API_KEY_FILE:-}"
	[ -n "$file" ] || fail "set PIG_MODEL_GATEWAY_API_KEY or PIG_MODEL_GATEWAY_API_KEY_FILE"
	[ -f "$file" ] || fail "no such key file: $file"
	tr -d '\n\r' <"$file"
}

resolve_models() {
	if [ -n "${PIG_MODEL_GATEWAY_MODELS:-}" ]; then
		printf '%s' "$PIG_MODEL_GATEWAY_MODELS"
		return
	fi
	[ -n "${PIG_MODEL:-}" ] || fail "set PIG_MODEL_GATEWAY_MODELS or PIG_MODEL"
	node -e '
		const prefix = process.argv[1] + "/";
		const model = process.argv[2];
		if (!model.startsWith(prefix)) {
			console.error(`✗ PIG_MODEL must select a gateway model as ${prefix}<id>`);
			process.exit(1);
		}
		process.stdout.write(JSON.stringify([model.slice(prefix.length)]));
	' "$GATEWAY_PROVIDER" "$PIG_MODEL"
}

resolve_selection() {
	node -e '
		const [provider, models, requested] = process.argv.slice(1);
		const ids = JSON.parse(models).map((entry) => (typeof entry === "string" ? entry : entry.id));
		const prefix = provider + "/";
		if (ids.length === 0) {
			console.error("✗ the declaration declares no model");
			process.exit(1);
		}
		const model = requested || prefix + ids[0];
		if (!model.startsWith(prefix)) {
			console.error(`✗ PIG_MODEL must select a gateway model as ${prefix}<id>, got ${model}`);
			process.exit(1);
		}
		if (!ids.includes(model.slice(prefix.length))) {
			console.error(`✗ PIG_MODEL selects ${model}, which the declaration does not list`);
			process.exit(1);
		}
		process.stdout.write(model);
	' "$GATEWAY_PROVIDER" "$1" "${PIG_MODEL:-}"
}

read_config_model() {
	sed -n 's/.*"PIG_MODEL": *"\([^"]*\)".*/\1/p' wrangler.jsonc | head -1
}

write_config_model() {
	node -e '
		const { readFileSync, writeFileSync } = require("node:fs");
		const file = "wrangler.jsonc";
		const source = readFileSync(file, "utf8");
		const pattern = /("PIG_MODEL"\s*:\s*)"(?:[^"\\]|\\.)*"/;
		if (!pattern.test(source)) throw new Error("wrangler.jsonc declares no PIG_MODEL var");
		writeFileSync(file, source.replace(pattern, (_, prefix) => `${prefix}"${process.argv[1]}"`));
	' "$1"
	printf '  wrangler.jsonc PIG_MODEL=%s\n' "$(read_config_model)"
}

check_required_vars() {
	local missing=""
	local name
	for name in $REQUIRED_VARS; do
		grep -q "\"${name}\"" wrangler.jsonc || missing="${missing} ${name}"
	done
	[ -z "$missing" ] || fail "wrangler.jsonc is missing live Worker vars:${missing}"
	printf '  %s\n' "$REQUIRED_VARS"
}

probe_gateway() {
	local base_url="$1"
	local api_key="$2"
	local status
	status=$(curl -s -m 20 -o "$LISTING" -w '%{http_code}' \
		-H "authorization: Bearer ${api_key}" "${base_url}/models" || true)
	case "$status" in
		200) step "gateway ${base_url} answered 200" ;;
		401 | 403) fail "gateway rejected the key (${status}); rotate it or pass another key" ;;
		000) fail "gateway ${base_url} is unreachable from this machine" ;;
		*) fail "gateway ${base_url}/models answered ${status}; use --no-probe if it serves no model list" ;;
	esac
	node -e '
		const { readFileSync } = require("node:fs");
		let listed;
		try {
			listed = new Set(JSON.parse(readFileSync(process.argv[2], "utf8")).data.map((model) => model.id));
		} catch {
			console.error("✗ the gateway did not answer with an OpenAI model list");
			process.exit(1);
		}
		const declared = JSON.parse(process.argv[1]).map((entry) => (typeof entry === "string" ? entry : entry.id));
		for (const id of declared) {
			console.log(listed.has(id) ? `  ok   ${id}` : `  warn ${id} is not listed by the gateway`);
		}
		console.log(`  ${listed.size} models listed`);
	' "$3" "$LISTING"
}

build_declaration() {
	node -e '
		const [baseUrl, apiKey, models] = process.argv.slice(1);
		process.stdout.write(JSON.stringify({ baseUrl, apiKey, models: JSON.parse(models) }));
	' "$1" "$2" "$3"
}

validate_declaration() {
	node --input-type=module -e '
		const { parseModelGateway } = await import("./src/durable/model-gateway.ts");
		const { resolveModel, createModelRuntime } = await import("./src/durable/models.ts");
		try {
			const gateway = parseModelGateway(process.argv[1]);
			if (!gateway) throw new Error("declaration parsed to nothing");
			const resolved = await resolveModel(createModelRuntime(gateway), process.argv[2], null);
			console.log(`  baseUrl ${gateway.baseUrl}`);
			console.log(`  models  ${gateway.models.map((model) => model.id).join(", ")}`);
			console.log(`  selects ${resolved.ref.provider}/${resolved.ref.modelId}`);
			console.log(`  wire    ${resolved.model.api}, context ${resolved.model.contextWindow}, max ${resolved.model.maxTokens}, reasoning ${resolved.model.reasoning}, compat ${resolved.model.compat ? "inherited" : "default"}`);
		} catch (error) {
			console.error(`✗ ${error.message}`);
			process.exit(1);
		}
	' "$1" "$2"
}

if [ "$MODE" = "rollback" ]; then
	[ -n "${PIG_MODEL:-}" ] || fail "set PIG_MODEL to the direct provider model to restore"
	step "rollback plan"
	printf '  wrangler.jsonc PIG_MODEL=%s\n' "$PIG_MODEL"
	printf '  delete secret PIG_MODEL_GATEWAY\n'
	printf '  npm run cf:deploy\n'
	if [ "${CONFIRM:-}" != "yes" ]; then
		printf '\nRe-run with CONFIRM=yes to execute.\n'
		exit 0
	fi
	write_config_model "$PIG_MODEL"
	npx wrangler secret delete PIG_MODEL_GATEWAY
	npm run cf:deploy
	printf '\nRolled back to %s. Provider secrets were never touched.\n' "$PIG_MODEL"
	exit 0
fi

step "resolving the declaration"
BASE_URL="${PIG_MODEL_GATEWAY_BASE_URL:-}"
[ -n "$BASE_URL" ] || fail "set PIG_MODEL_GATEWAY_BASE_URL"
API_KEY=$(resolve_api_key)
[ -n "$API_KEY" ] || fail "the gateway key is empty"
MODELS=$(resolve_models)
MODEL=$(resolve_selection "$MODELS")
printf '  baseUrl %s\n' "$BASE_URL"
printf '  key     %s\n' "$(mask_key "$API_KEY")"

if [ "$PROBE" = "1" ]; then
	probe_gateway "$BASE_URL" "$API_KEY" "$MODELS"
else
	step "skipping the reachability probe"
fi

step "building and validating the declaration"
DECLARATION=$(build_declaration "$BASE_URL" "$API_KEY" "$MODELS")
validate_declaration "$DECLARATION" "$MODEL"

step "checking the deploy configuration"
check_required_vars
CURRENT_MODEL=$(read_config_model)
if [ "$CURRENT_MODEL" = "$MODEL" ]; then
	printf '  wrangler.jsonc PIG_MODEL already %s\n' "$MODEL"
elif [ "$MODE" = "dry-run" ]; then
	printf '  wrangler.jsonc PIG_MODEL would change %s -> %s\n' "${CURRENT_MODEL:-<unset>}" "$MODEL"
fi

if [ "$MODE" = "dry-run" ]; then
	step "dry run: nothing was changed; apply with:"
	printf '  scripts/deploy-model-gateway.sh\n'
	exit 0
fi

if [ "$CURRENT_MODEL" != "$MODEL" ]; then
	step "updating the PIG_MODEL var"
	write_config_model "$MODEL"
fi

step "setting the gateway secret"
printf '%s' "$DECLARATION" | npx wrangler secret put PIG_MODEL_GATEWAY

step "deploying the Worker"
npm run cf:deploy

step "next"
cat <<'EOF'
  npx wrangler tail                       # watch one job pick up the gateway
  @<app> <anything>                       # an intent job needs a model call
  GET /api/jobs?repo=owner/name&limit=5   # confirm the job started
  PIG_MODEL=<direct model> scripts/deploy-model-gateway.sh --rollback CONFIRM=yes
EOF

step "gateway"
printf '  %s selects %s\n' "$BASE_URL" "$MODEL"
