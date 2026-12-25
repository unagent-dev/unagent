// Comprehensive, fully-commented reference configuration written on first run.
// Every key is commented out: unAgent runs on built-in defaults until you
// uncomment and set what you need. At minimum configure a model (section 1).
// renderSettings (in settings-template.ts) is still used when converting an old settings.json.
export const SETTINGS_REFERENCE_TEMPLATE = `# =============================================================================
# unAgent settings reference
# -----------------------------------------------------------------------------
# This file is generated on first run. EVERY option below is commented out;
# unAgent uses safe built-in defaults until you uncomment a value.
#
# How to use:
#   1. Configure at least one model (section 1) - the agent cannot run without it.
#   2. Uncomment the sections you want and fill in values.
#   3. Save; the daemon reloads/restarts when the file changes.
#
# Comments start with '#'. TOML tables are [section] or [section.subsection].
# Strings use double quotes. Lists use square brackets, e.g. ["a", "b"].
# Environment references such as \${VAR_NAME} are expanded from the environment
# (useful for secrets; never write a token you can avoid into this file).
#
# The config directory defaults to ~/.unAgent (override with UNAGENT_HOME).
# =============================================================================


# =============================================================================
# 1) MODEL CONFIGURATION (required)
# -----------------------------------------------------------------------------
# Three supported styles. Pick ONE. The recommended style is A or B because it
# lets you define several models and switch with /model.
# =============================================================================

# -----------------------------------------------------------------------------
# Style A (recommended): named models + a selection.
# Each [models.<name>] is a model the main agent and /model can use.
# The name must match ^[a-z][a-z0-9-]*$ (lowercase letters/digits/dash; no length cap).
# -----------------------------------------------------------------------------
# [models.deepseek]
# # Built-in model plugin:
# #   "model-openai-auto" (default) - try /responses, fall back to /chat/completions; explicit compat/responses force one protocol
# #   "model-anthropic"              - the Anthropic Messages API
# plugin = "model-openai-compat"
#
# # Chat endpoint base URL (do not include /chat/completions).
# base_url = "https://api.deepseek.com"
#
# # Model id sent to the endpoint.
# model = "deepseek-chat"
#
# # Credentials: prefer an environment variable. Set api_key_env to the NAME
# # of the variable that holds the key (the variable itself is read, not its value).
# api_key_env = "DEEPSEEK_API_KEY"
# # Alternatively put the key directly here (file is stored 0600):
# # api_key = "sk-..."
#
# # Optional request headers, e.g. for a gateway that needs a team header.
# # [models.deepseek.headers]
# # "X-Team" = "my-team"
#
# # Max prompt tokens before a request is refused instead of sent.
# # Integer >= 1000; omit for the built-in default of 1,000,000.
# context_window = 1000000
#
# # Thinking/reasoning effort for this model. Accepted levels depend on the
# # provider; common values are "low", "medium", "high", "max" (DeepSeek uses
# # "low"/"high"/"max"). Invalid levels are reported when you switch live.
# reasoning_effort = "high"
#
# # Extended thinking: "enabled" or "disabled"; omit for the provider default.
# thinking = "enabled"
#
# # Description the main agent sees when it picks a model for a subagent.
# description = "Fast general-purpose model"
#
# # Levels advertised for /model when the endpoint does not expose /models.
# effort_levels = ["low", "high", "max"]

# Which [models.<name>] the main agent starts on.
# [selected_model]
# name = "deepseek"
# # Optional default effort for fresh top-level sessions.
# reasoning_effort = "high"

# -----------------------------------------------------------------------------
# Style B: a provider endpoint with automatic model discovery.
# [providers.<name>] defines one endpoint + shared credentials; [selected_model]
# names a provider and a model id (or use "discover = true" to fetch GET /models).
# Discovered keys are "<provider>/<raw-id>" and display as "[<provider>] <raw-id>",
# so equal ids from different providers stay distinct.
# -----------------------------------------------------------------------------
# [providers.deepseek]
# plugin = "model-openai-compat"
# base_url = "https://api.deepseek.com"
# api_key_env = "DEEPSEEK_API_KEY"
# # GET /models is fetched in parallel per provider with 3 exponential-backoff retries;
# # /model opens instantly, polls while loading, shows the error reason, and the r key reloads only the active provider.
# discover = true  # optional source = "model-source-http" (default) or "model-source-reasoning-efforts"
# # Only model ids matching these globs are offered (omit to offer all).
# allow = ["deepseek-chat", "deepseek-reasoner"]
# context_window = 1000000
# effort_levels = ["low", "high", "max"]
# # Per-model effort overrides keyed by the endpoint's own model id:
# # [providers.deepseek.effort_levels_by_model]
# # "deepseek-reasoner" = ["high", "max"]
#
# [selected_model]
# provider = "deepseek"
# model = "deepseek-chat"

# -----------------------------------------------------------------------------
# Style C: legacy single [model] table (still supported; becomes model "default").
# -----------------------------------------------------------------------------
# [model]
# base_url = "https://api.deepseek.com"
# model = "deepseek-chat"
# api_key_env = "DEEPSEEK_API_KEY"
# context_window = 1000000
# reasoning_effort = "high"
# thinking = "enabled"
# [model.headers]
# "X-Team" = "my-team"

# Style D: ChatGPT/Codex subscription (run codex login once; no API key).
# Reuses ~/.codex/auth.json or $CODEX_HOME/auth.json; usage is subscription quota.
# [models.codex]
# plugin = "model-codex-subscription"
# model = "gpt-5.6-sol"
# # auth_file = "/path/auth.json"  # optional
# # reasoning_effort = "high"
# [selected_model]
# name = "codex"
# A local codex login adds its models to /model. The strict [codex] table takes auto_detect (bool) and proxy_url:
# [codex]
# auto_detect = false  # proxy_url = "http://127.0.0.1:1086" sets a Codex-only proxy that beats global [network]; bare host:port -> http://, and UNAGENT_CODEX_PROXY overrides it

# Override the selected model without editing this file: UNAGENT_MODEL_BASE_URL,
#   UNAGENT_MODEL, UNAGENT_API_KEY_ENV (name of the env var holding the key).
#   e.g. UNAGENT_MODEL=gpt-4o UNAGENT_API_KEY_ENV=OPENAI_API_KEY unagent
# /model tuning (optional): UNAGENT_MODEL_RETRIES (0-10, dflt 3), UNAGENT_MODEL_DISCOVERY_TIMEOUT_MS (dflt 5000), UNAGENT_MODEL_POLL_MS (dflt 900)


# =============================================================================
# 2) APPROVAL / PERMISSIONS
# -----------------------------------------------------------------------------
# Controls when tool calls ask for confirmation. The shell tool is destructive;
# file reads and searches are read-only.
# =============================================================================
# [approval]
# # mode chooses the default policy:
# #   "ask"        - confirm EVERY tool call (safest).
# #   "read-only"  - read-only tools (read/search/list/fetch) run without asking;
# #                  write/exec tools still ask. This is the built-in default.
# #   "allow-all"  - never ask; full access like Claude Code bypassPermissions:
# #                  file tools and shell reach the whole machine as this user,
# #                  and the shell OS sandbox is lifted. Recognized critical-path
# #                  rm/rmdir (root, system directories, home, the working
# #                  directory and its parents) still asks unless
# #                  allow_critical_removal is true. Use only in trusted or
# #                  isolated environments.
# mode = "read-only"
#
# # Tool names that always run without asking, e.g. ["read_file", "grep", "glob"].
# allow_tools = []
#
# # Tool names that are always denied. Deny wins over allow and over the mode.
# # Example: deny shell entirely: ["shell", "shell_output", "shell_kill"]
# deny_tools = []
#
# # Set true to also skip the critical-path rm/rmdir prompt under allow-all
# # (Claude Code parity for CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS).
# # Prefer the UNAGENT_ALLOW_CRITICAL_REMOVAL=1 launch env var for one-offs.
# # allow_critical_removal = false
#
# # Isolation axis (orthogonal to mode). Recommended sandboxed yolo:
# # set sandbox = "on" and fs_scope = "workspace" under mode = "allow-all".
# # Omit both for whole-machine allow-all (Claude bare-metal default).
# # sandbox: "on"|"off"; fs_scope: "workspace"|"full".


# -----------------------------------------------------------------------------
# 2b) SHELL SANDBOX
# -----------------------------------------------------------------------------
# OS shell isolation (macOS sandbox-exec / Linux bubblewrap; no native Windows).
# Separate from approval mode: ask/read-only are sandboxed; allow-all is not
# unless you set sandbox="on" above or use /approval sandbox on + fs workspace.
# [sandbox]
# mode = "auto"   # "auto" (error if no sandbox) | "off" (native shell)
# network = false # outbound network for sandboxed commands
# writable = []   # extra dirs writable besides cwd/tmp
# [network] proxy_url = "http://127.0.0.1:1086"; no_proxy = ["localhost", "127.0.0.1", ".byted.org"]; env UNAGENT_PROXY/HTTPS_PROXY/HTTP_PROXY wins at startup.


# =============================================================================
# 3) AGENT LIMITS
# -----------------------------------------------------------------------------
# Bounds on a single turn / script run. All optional; unset means no limit.
# =============================================================================
# [agent]
# # Maximum model requests (steps) per turn for every agent; stops runaway loops. Positive integer.
# max_steps = 200
# # Maximum run_script calls one code-mode script may make in a turn; e.g. 50.
# max_script_calls = 50
# # After this many direct read-only calls in a turn, suggest run_script batching; 0 off.
# script_hint_after = 3
# default_presentation = "code"  # native (default) | code (global Code mode) | auto; /code overrides
# disabled_tools = ["channel_open"]  # exact names; hidden from the model, which saves tokens. defer_tools = false turns off deferred loading (on by default: only a core set of schemas is sent and the model loads the rest with tool_search); always_loaded_tools = ["web_fetch"] adds names to the core set
# [background_tasks]  # max_agent_tasks = 16, max_shell_processes = 16 (1..10000)
# Env overrides: UNAGENT_MAX_BACKGROUND_AGENT_TASKS / UNAGENT_MAX_BACKGROUND_SHELL_PROCESSES
# [steer]
# # Mid-turn steer (press Enter while working): injected at the next safe step boundary.
# # The envelope prefix frames it as a correction; set envelope = false for verbatim text.
# envelope = true


# =============================================================================
# 4) CROSS-SESSION MEMORY
# -----------------------------------------------------------------------------
# Memory stores facts across sessions under ~/.unAgent/memory.
# =============================================================================
# [memory]
# # Memory operating mode:
# #   "off"      - memory disabled entirely.
# #   "manual"   - memories are injected/usable and memory tools work, but
# #                candidate records are only created/consolidated on demand
# #                (default).
# #   "assist"   - background idle sessions propose candidate memories for
# #                review; nothing is auto-consolidated.
# #   "auto"     - candidates are created and consolidated automatically.
# mode = "manual"
#
# # Inject recalled memories into the system prompt.
# use_memories = true
# # Register the memory tools (memory_search / memory_save / ...).
# register_tools = true
# # Max characters of the injected memory section. Integer 1000..100000.
# max_section_chars = 12000
#
# # Automatic extraction of candidate memories from idle past sessions.
# [memory.extraction]
# enabled = false
# # Consider sessions up to this many days old. Integer 1..365.
# max_session_age_days = 30
# # Only sessions idle for at least this many hours. Number 0..168 (fractions ok).
# min_session_idle_hours = 6
# # Candidate records produced per scheduler tick. Integer 1..20.
# max_sessions_per_tick = 2
# # Redact secrets (keys/tokens) before storing candidates.
# redact_secrets = true
# min_confidence = 0.55 # 0..1; higher is stricter for background candidates
# # Merging/compacting stored memory records on a cooldown.
# [memory.consolidation]
# enabled = false
# # Merge once this many records accumulate. Integer 1..1000.
# max_records = 128
# # Minimum minutes between consolidation runs. Integer 1..10080 (7 days).
# cooldown_minutes = 60
# # Max characters of a consolidated summary. Integer 1000..100000.
# summary_max_chars = 10000


# =============================================================================
# 5) MCP SERVERS
# -----------------------------------------------------------------------------
# Each [mcp.servers.<name>] is one server. Tools appear as <name>.<tool> and
# /mcp lists them. <name> may contain letters, digits, "-" and "_".
# Values support \${VAR} expansion from the environment.
# =============================================================================
#
# Local stdio server (spawned as a subprocess; runs inside the OS sandbox):
# [mcp.servers.notes]
# type = "stdio"                 # optional; inferred from "command"
# command = "npx"
# args = ["-y", "notes-mcp-server"]
# cwd = "/path/to/server"        # optional working directory
# data_dir = "/path/to/data"     # optional data directory passed to the server
# [mcp.servers.notes.env]
# NOTES_TOKEN = "\${NOTES_TOKEN}"   # expanded from the environment
#
# Remote HTTP server:
# [mcp.servers.remote]
# type = "http"                  # or omit "type" when "url" is set
# url = "https://mcp.example.com/mcp"
# [mcp.servers.remote.headers]
# Authorization = "Bearer \${MCP_TOKEN}"


# =============================================================================
# 6) COLLABORATING AGENTS (advanced)
# -----------------------------------------------------------------------------
# Capabilities bundle tools into a named capability; presets define reusable
# subagent profiles. Names are arbitrary. These are offered to the main agent
# when it spawns collaborating agents.
#
# Every model reachable via [providers.*] discovery is also offered to
# start_agent using its provider-qualified key (the same key /model uses), along
# with explicit [models.<name>] entries. Equal raw ids from different providers
# remain separate; an explicit entry wins only if it uses the same key.
# start_agent is registered whenever the catalog has a model/capability/preset.
# =============================================================================
#
# [capabilities.shell]
# description = "Run shell commands."
# plugins = ["tools-shell"]       # built-in plugin names
#
# [presets.reviewer]
# description = "Reviews a change and reports problems; does not edit files."
# model = "deepseek"              # name of a [models.<name>] entry
# prompt = "You review code. Report problems concisely; do not edit files."
# add = ["tools-fs"]              # extra plugins/capabilities for this preset
# trusted = true                  # skip some confirmation for this preset


# =============================================================================
# 7) SKILLS (no configuration needed)
# -----------------------------------------------------------------------------
# User-global skills are auto-discovered from <unAgent-home>/skills (default
# ~/.unAgent/skills; override with UNAGENT_HOME). They apply to every project
# and appear as user:<name> commands. Create one with /create-skill <name>
# (add --project to scaffold it in the current project instead).
#
# Skills shipped in a project are auto-discovered from <project>/skills,
# <project>/.agents/skills and <project>/.claude/skills (and the Git root).
# They appear as project:<name> slash commands in that session and in the skill
# tool / Skills prompt section. Installed plugin-package skills use <pkg>:<name>.
# No setting is required here.
# =============================================================================
`;

