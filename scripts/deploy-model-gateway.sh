#!/usr/bin/env bash
# Points the deployed PiG Worker at an OpenAI-compatible model gateway.
#
# The model is selected by the PIG_MODEL Worker var in wrangler.jsonc, not by a
# secret: Cloudflare refuses a secret whose name is already a var. The gateway
# declaration holds the apiKey, so it stays a secret.
#
# Recommended workflow (local gitignored JSON file):
#   cp .model-gateway.example.json .model-gateway.json
#   # edit .model-gateway.json with your baseUrl, apiKey, and models
#   npm run cf:gateway -- --dry-run          # validate only, touch nothing
#   npm run cf:gateway -- --secret-only      # validate and update PIG_MODEL_GATEWAY secret only
#   npm run cf:gateway                       # validate, update secret, and deploy Worker
#
# Usage:
#   scripts/deploy-model-gateway.sh [--file PATH] [--dry-run] [--no-probe] [--secret-only|--no-deploy]
#   scripts/deploy-model-gateway.sh --rollback    # back to a direct provider model
#
# Configuration sources (file takes precedence unless PIG_MODEL_GATEWAY_BASE_URL is set):
#   1) JSON file: --file PATH, PIG_MODEL_GATEWAY_FILE, or ./.model-gateway.json
#      Same schema as PIG_MODEL_GATEWAY ({ baseUrl, apiKey, models }).
#   2) Environment variables:
#      PIG_MODEL_GATEWAY_BASE_URL     OpenAI-compatible base URL, e.g. https://gateway.example/v1
#      PIG_MODEL_GATEWAY_API_KEY      bearer key sent to that endpoint
#                                     (or PIG_MODEL_GATEWAY_API_KEY_FILE holding it)
#      PIG_MODEL_GATEWAY_MODELS       JSON array of model ids/objects to declare
#
# Optional:
#   PIG_MODEL                      model to select; defaults to wrangler.jsonc's PIG_MODEL
#                                  (when gateway/*) or gateway/<first id>
#   SKIP_PROBE=1                   skip the GET <base>/models reachability probe
#   CONFIRM=yes                    required to run --rollback
set -euo pipefail

cd "$(dirname "$0")/.."

GATEWAY_PROVIDER="gateway"
DEFAULT_GATEWAY_FILE=".model-gateway.json"
# A deploy deletes every Worker var missing from wrangler.jsonc. These carry the
# live deployment's behavior, so the script refuses to deploy without them.
REQUIRED_VARS="PIG_APP_SLUG PIG_TABLE_PREFIX PIG_ALLOWED_ACTORS PIG_MODEL"
MODE="apply"
PROBE=1
DEPLOY=1
GATEWAY_FILE="${PIG_MODEL_GATEWAY_FILE:-}"

if [ "${SKIP_PROBE:-0}" = "1" ]; then
	PROBE=0
fi

while [ "$#" -gt 0 ]; do
	case "$1" in
		--dry-run) MODE="dry-run" ;;
		--rollback) MODE="rollback" ;;
		--no-probe) PROBE=0 ;;
		--no-deploy | --secret-only) DEPLOY=0 ;;
		--file)
			shift
			[ "$#" -gt 0 ] || { printf 'missing path for --file\n' >&2; exit 64; }
			GATEWAY_FILE="$1"
			;;
		--file=*)
			GATEWAY_FILE="${1#--file=}"
			;;
		-h | --help)
			awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
			exit 0
			;;
		*)
			printf 'unknown argument: %s\n' "$1" >&2
			exit 64
			;;
	esac
	shift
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

read_config_var() {
	local var_name="$1"
	sed -n "s/.*\"${var_name}\": *\"\\([^\"]*\\)\".*/\\1/p" wrangler.jsonc | head -1
}

read_config_model() {
	read_config_var "PIG_MODEL"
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
	local selected="${PIG_MODEL:-$(read_config_model)}"
	[ -n "$selected" ] || fail "set PIG_MODEL_GATEWAY_MODELS or PIG_MODEL"
	node -e '
		const prefix = process.argv[1] + "/";
		const model = process.argv[2];
		if (!model.startsWith(prefix)) {
			console.error(`✗ PIG_MODEL must select a gateway model as ${prefix}<id>`);
			process.exit(1);
		}
		process.stdout.write(JSON.stringify([model.slice(prefix.length)]));
	' "$GATEWAY_PROVIDER" "$selected"
}

resolve_selection() {
	local models_json="$1"
	local requested="${PIG_MODEL:-}"
	if [ -z "$requested" ]; then
		local configured
		configured=$(read_config_model)
		if [[ "$configured" == "${GATEWAY_PROVIDER}/"* ]]; then
			requested="$configured"
		fi
	fi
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
		const bare = model.slice(prefix.length).replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
		if (!ids.includes(bare)) {
			console.error(`✗ PIG_MODEL selects ${model}, which the declaration does not list (declared: ${ids.join(", ")})`);
			process.exit(1);
		}
		process.stdout.write(model);
	' "$GATEWAY_PROVIDER" "$models_json" "$requested"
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

load_declaration_file() {
	local file="$1"
	[ -f "$file" ] || fail "gateway config file not found: $file"
	node --input-type=module -e '
		const { readFileSync } = await import("node:fs");
		const { parseModelGateway } = await import("./src/durable/model-gateway.ts");
		const raw = readFileSync(process.argv[1], "utf8");
		// Validate schema and reject unknown fields before compacting.
		parseModelGateway(raw, process.argv[1]);
		process.stdout.write(JSON.stringify(JSON.parse(raw)));
	' "$file"
}

extract_declaration_field() {
	node -e '
		const parsed = JSON.parse(process.argv[1]);
		const field = process.argv[2];
		const value = parsed[field];
		process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
	' "$1" "$2"
}

hydrate_declaration() {
	node --input-type=module -e '
		const { parseModelGateway, materializeModelGateway } = await import("./src/durable/model-gateway.ts");
		const { lookupBuiltinCatalogModel } = await import("./src/durable/models.ts");
		const gateway = parseModelGateway(process.argv[1]);
		if (!gateway) throw new Error("declaration parsed to nothing");
		const materialized = materializeModelGateway(gateway, lookupBuiltinCatalogModel);
		process.stdout.write(JSON.stringify(materialized));
	' "$1"
}

validate_declaration() {
	local declaration="$1"
	local primary_model="$2"
	local decision_model
	local ilink_model
	decision_model=$(read_config_var "PIG_DECISION_MODEL")
	ilink_model=$(read_config_var "PIG_ILINK_MODEL")

	node --input-type=module -e '
		const { createModels } = await import("@earendil-works/pi-ai/models");
		const { parseModelGateway, registerModelGateway } = await import("./src/durable/model-gateway.ts");
		const { resolveModel } = await import("./src/durable/model-resolution.ts");
		const { resolveGatewayDecisionEndpoint } = await import("./src/agent/decision.ts");
		const [rawDeclaration, primaryModel, decisionModel, ilinkModel] = process.argv.slice(1);
		try {
			const gateway = parseModelGateway(rawDeclaration);
			if (!gateway) throw new Error("declaration parsed to nothing");
			// Validate against a catalog-free registry matching Cloudflare Worker openDoModels().
			const runtime = createModels();
			registerModelGateway(runtime, gateway);
			const resolved = await resolveModel(runtime, primaryModel, null);
			console.log(`  baseUrl ${gateway.baseUrl}`);
			console.log(`  models  ${gateway.models.map((model) => model.id).join(", ")}`);
			console.log(`  selects ${resolved.ref.provider}/${resolved.ref.modelId}`);
			console.log(`  wire    ${resolved.model.api}, context ${resolved.model.contextWindow}, max ${resolved.model.maxTokens}, reasoning ${resolved.model.reasoning}, input [${resolved.model.input.join(", ")}], compat ${resolved.model.compat ? "configured" : "default"}`);
			if (ilinkModel && ilinkModel.startsWith("gateway/")) {
				const extra = await resolveModel(runtime, ilinkModel, null);
				console.log(`  PIG_ILINK_MODEL -> ${extra.ref.provider}/${extra.ref.modelId}`);
			}
			if (decisionModel && decisionModel.startsWith("gateway/")) {
				const decision = resolveGatewayDecisionEndpoint(decisionModel, gateway);
				if (!decision) throw new Error(`Invalid PIG_DECISION_MODEL: ${decisionModel}`);
				console.log(`  PIG_DECISION_MODEL -> ${decision.model} (via ${decision.baseUrl}/systemone; does not need to be in models[])`);
			}
		} catch (error) {
			console.error(`✗ ${error.message}`);
			process.exit(1);
		}
	' "$declaration" "$primary_model" "$decision_model" "$ilink_model"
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
if [ -z "$GATEWAY_FILE" ] && [ -z "${PIG_MODEL_GATEWAY_BASE_URL:-}" ] && [ -f "$DEFAULT_GATEWAY_FILE" ]; then
	GATEWAY_FILE="$DEFAULT_GATEWAY_FILE"
fi

if [ -n "$GATEWAY_FILE" ]; then
	printf '  source  %s\n' "$GATEWAY_FILE"
	DECLARATION=$(load_declaration_file "$GATEWAY_FILE")
	BASE_URL=$(extract_declaration_field "$DECLARATION" "baseUrl")
	API_KEY=$(extract_declaration_field "$DECLARATION" "apiKey")
	MODELS=$(extract_declaration_field "$DECLARATION" "models")
else
	BASE_URL="${PIG_MODEL_GATEWAY_BASE_URL:-}"
	[ -n "$BASE_URL" ] || fail "create ${DEFAULT_GATEWAY_FILE} from .model-gateway.example.json (or pass --file <path> / set PIG_MODEL_GATEWAY_BASE_URL)"
	API_KEY=$(resolve_api_key)
	[ -n "$API_KEY" ] || fail "the gateway key is empty"
	MODELS=$(resolve_models)
	DECLARATION=$(build_declaration "$BASE_URL" "$API_KEY" "$MODELS")
fi

MODEL=$(resolve_selection "$MODELS")
printf '  baseUrl %s\n' "$BASE_URL"
printf '  key     %s\n' "$(mask_key "$API_KEY")"

if [ "$PROBE" = "1" ]; then
	probe_gateway "$BASE_URL" "$API_KEY" "$MODELS"
else
	step "skipping the reachability probe"
fi

step "hydrating aliases and validating against wrangler.jsonc"
DECLARATION=$(hydrate_declaration "$DECLARATION")
validate_declaration "$DECLARATION" "$MODEL"

step "checking the deploy configuration"
check_required_vars
CURRENT_MODEL=$(read_config_model)
if [ "$CURRENT_MODEL" = "$MODEL" ]; then
	printf '  wrangler.jsonc PIG_MODEL already %s\n' "$MODEL"
elif [ "$MODE" = "dry-run" ]; then
	printf '  wrangler.jsonc PIG_MODEL would change %s -> %s\n' "${CURRENT_MODEL:-<unset>}" "$MODEL"
fi

if [ "$DEPLOY" = "0" ] && [ "$CURRENT_MODEL" != "$MODEL" ]; then
	fail "wrangler.jsonc PIG_MODEL would change (${CURRENT_MODEL:-<unset>} -> $MODEL); re-run without --secret-only so the secret and var are published together"
fi

if [ "$MODE" = "dry-run" ]; then
	step "dry run: nothing was changed; apply with:"
	if [ "$DEPLOY" = "0" ]; then
		printf '  npm run cf:gateway -- --secret-only\n'
	else
		printf '  npm run cf:gateway\n'
	fi
	exit 0
fi

if [ "$CURRENT_MODEL" != "$MODEL" ]; then
	step "updating the PIG_MODEL var"
	write_config_model "$MODEL"
fi

step "setting the gateway secret"
printf '%s' "$DECLARATION" | npx wrangler secret put PIG_MODEL_GATEWAY

if [ "$DEPLOY" = "1" ]; then
	step "deploying the Worker"
	npm run cf:deploy
else
	step "skipping Worker deploy (--secret-only)"
fi

step "next"
cat <<'EOF'
  npx wrangler tail                       # watch one job pick up the gateway
  @<app> <anything>                       # an intent job needs a model call
  GET /api/jobs?repo=owner/name&limit=5   # confirm the job started
  PIG_MODEL=<direct model> scripts/deploy-model-gateway.sh --rollback CONFIRM=yes
EOF

step "gateway"
printf '  %s selects %s\n' "$BASE_URL" "$MODEL"
