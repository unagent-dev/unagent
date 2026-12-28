use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::attachments::{self, PendingAttachment};

use serde_json::{json, Value};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthChar;

const MAX_ROWS: usize = 1_000;
const RESUME_HISTORY_ROW_LIMIT: usize = 200;
pub const AGENT_PANEL_WINDOW: usize = 4;
pub const APPROVAL_CHOICES: [(&str, &str, &str); 3] = [
    ("allow", "once", "允许一次 / Allow once"),
    ("allow", "session", "本会话允许 / Allow for session"),
    ("deny", "once", "拒绝 / Deny"),
];
/// Modal choices for entering allow-all; index 0 is the recommended sandboxed flavor.
pub const ALLOW_ALL_CHOICES: [&str; 2] = ["sandboxed", "full"];

pub(crate) fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn plain_row(text: impl Into<String>, tone: Tone) -> Row {
    Row {
        text: text.into(),
        tone,
        kind: RowKind::Plain,
        block_id: None,
        duration_ms: None,
    }
}

fn plain_rows(text: impl AsRef<str>, tone: Tone) -> Vec<Row> {
    vec![plain_row(text.as_ref().to_string(), tone)]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Normal,
    User,
    Dim,
    Tool,
    Ok,
    Error,
    Warn,
    /// A message steered into the active turn at a boundary.
    Steer,
    Notification,
}

/// User delivery intent or a read-only peer notification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PendingKind {
    Steer,
    Queue,
    Notification(String),
}

/// An accepted input not yet delivered to the model, shown in the dock above
/// the composer until it is claimed by `turn/steered` or bound by `turn/started`.
#[derive(Debug, Clone)]
pub struct PendingInput {
    pub id: String,
    pub text: String,
    pub kind: PendingKind,
    /// Turn the steer targets (the active turn at acceptance), when known.
    pub turn_id: Option<String>,
    /// File names of images carried by this input (empty for text-only).
    pub image_names: Vec<String>,
}

fn input_ids(event: &Value) -> impl Iterator<Item = &str> {
    event
        .get("inputIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn is_notification(input: &Value) -> bool {
    str_field(input, "source") == Some("peer") && str_field(input, "intent") == Some("notification")
}

fn notification_label(input: &Value) -> String {
    let mut label = "background task".to_owned();
    if let Some(meta) = input.get("notification") {
        for key in ["status", "agentName", "taskId"] {
            if let Some(value) = str_field(meta, key) {
                label.push_str(" · ");
                label.push_str(value);
            }
        }
    }
    label
}

fn delivered_notification(label: &str, text: &str) -> Vec<Row> {
    let header = format!("◆ {label} · delivered");
    let content = format!("{header}\n{text}");
    let block_id = format!("notification-{:016x}", fnv1a64(content.as_bytes()));
    vec![Row {
        text: content,
        tone: Tone::Notification,
        kind: RowKind::Notification,
        block_id: Some(block_id),
        duration_ms: None,
    }]
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

impl PendingInput {
    fn notification(input: &Value) -> Option<Self> {
        Some(Self {
            id: str_field(input, "inputId")?.to_owned(),
            text: str_field(input, "text").unwrap_or_default().to_owned(),
            kind: PendingKind::Notification(notification_label(input)),
            turn_id: None,
            image_names: Vec::new(),
        })
    }

    /// Short display id for a turn, trimmed to 8 chars.
    pub fn short_turn_id(id: &str) -> String {
        let trimmed = id.trim_start_matches("turn_").trim_start_matches('t');
        let candidate = if trimmed.is_empty() { id } else { trimmed };
        candidate.chars().take(8).collect()
    }

    /// Text shown in the dock / transcript for this input: the message text,
    /// or an image marker when the submission was image-only.
    pub fn display_text(&self) -> String {
        if !self.text.trim().is_empty() {
            return self.text.clone();
        }
        if self.image_names.is_empty() {
            return self.text.clone();
        }
        format!("📎 {}", self.image_names.join(", "))
    }
}

/// One `attachment.put` request awaiting its response. Used to label failures
/// with the local file name and to drop the waiter when a reconnect orphans it.
#[derive(Debug, Clone)]
struct AttachmentUpload {
    name: String,
    size: u64,
}

/// A `turn.submit`/`turn.steer` request awaiting acknowledgement. `draft` is
/// restored into the composer on RPC failure; `attachment_ids` are the staged
/// refs carried by this submit so a successful ack removes exactly those chips.
#[derive(Debug, Clone)]
struct PendingTurnSend {
    draft: String,
    attachment_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash)]
pub enum RowKind {
    #[default]
    Plain,
    Markdown,
    /// Actual reasoning usage for this message, not the session total.
    Reasoning {
        tokens: Option<u64>,
    },
    Tool,
    /// A background-task notification with a purple header and collapsible body.
    Notification,
}

#[derive(Debug, Clone)]
pub struct Row {
    pub text: String,
    pub tone: Tone,
    pub kind: RowKind,
    pub block_id: Option<String>,
    pub duration_ms: Option<u128>,
}

#[derive(Debug, Clone)]
pub struct MenuForm {
    pub model: String,
    pub effort: String,
    pub context_window: String,
    pub ratio: String,
    pub active: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanStep {
    pub text: String,
    pub status: PlanStatus,
}

#[derive(Debug, Clone)]
pub struct BlockRegion {
    pub id: String,
    pub y: u16,
    pub height: u16,
}

#[derive(Debug, Clone)]
pub struct CopyRegion {
    pub source_id: u64,
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub text: String,
}

/// A clickable hyperlink screen rectangle.
#[derive(Debug, Clone)]
pub struct LinkRegion {
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub url: String,
}

#[derive(Debug, Clone, Copy)]
pub struct CopyFeedback {
    pub source_id: u64,
    pub expires_at: Instant,
}

#[derive(Debug, Clone)]
pub struct TranscriptRenderCache {
    pub fingerprint: u64,
    pub lines: Vec<ratatui::text::Line<'static>>,
    pub meta: Vec<crate::markdown::TranscriptLineMeta>,
    pub blocks: Vec<(String, usize, usize)>,
    pub copies: Vec<crate::markdown::CopyTarget>,
    pub links: Vec<crate::markdown::LinkTarget>,
    /// Running tool headers as (line index inside `lines`, tool name). The
    /// sweep is repainted per frame on the visible slice, so tick is not part
    /// of the fingerprint.
    pub shimmer: Vec<(usize, String)>,
}

#[derive(Debug, Clone, Default)]
pub struct AgentHistoryView {
    pub id: String,
    pub name: String,
    pub rows: Vec<Row>,
    /// Number of wrapped output lines held above the latest edge.
    pub scroll: usize,
    pub error: Option<String>,
    pub running_tools: HashSet<String>,
    pub nested_tools: HashSet<String>,
    pub pending_notifications: Vec<PendingInput>,
    thinking_steps: ThinkingSteps,
}

#[derive(Debug, Clone)]
struct PendingAgentHistory {
    id: String,
    name: String,
    log_path: Option<String>,
}

/// Lifecycle status of a detached background task, mirroring
/// `BackgroundTaskStatus` in `@unagent/contracts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundTaskStatus {
    Running,
    Completed,
    Failed,
    Killed,
}

impl BackgroundTaskStatus {
    pub fn parse(value: &str) -> Self {
        match value {
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            "killed" => Self::Killed,
            _ => Self::Running,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Killed => "killed",
        }
    }
}

/// One background execution record projected from snapshot/events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessTask {
    pub id: String,
    pub command: String,
    pub status: String,
    pub exit_code: Option<i64>,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub pid: Option<u64>,
    pub log_path: Option<String>,
    pub orphaned: bool,
}

impl ProcessTask {
    fn from_value(value: &Value) -> Option<Self> {
        Some(Self {
            id: str_field(value, "id")?.to_string(),
            command: str_field(value, "command").unwrap_or("").to_string(),
            status: str_field(value, "status").unwrap_or("running").to_string(),
            exit_code: value.get("exitCode").and_then(Value::as_i64),
            started_at: value.get("startedAt").and_then(Value::as_u64).unwrap_or(0),
            finished_at: value.get("finishedAt").and_then(Value::as_u64),
            pid: value.get("pid").and_then(Value::as_u64),
            log_path: value
                .get("logPath")
                .and_then(Value::as_str)
                .map(str::to_string),
            orphaned: value
                .get("orphaned")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    pub fn is_running(&self) -> bool {
        self.status == "running"
    }

    pub fn age_ms(&self, now_ms: u64) -> u64 {
        self.finished_at
            .unwrap_or(now_ms)
            .saturating_sub(self.started_at)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DetailTaskRow {
    Agent(BackgroundTask),
    Process(ProcessTask),
}

impl DetailTaskRow {
    pub fn id(&self) -> &str {
        match self {
            Self::Agent(task) => &task.id,
            Self::Process(task) => &task.id,
        }
    }

    pub fn title(&self) -> &str {
        match self {
            Self::Agent(task) => &task.name,
            Self::Process(task) => &task.command,
        }
    }

    pub fn status(&self) -> &str {
        match self {
            Self::Agent(task) => task.status.as_str(),
            Self::Process(task) => &task.status,
        }
    }

    pub fn age_ms(&self, now_ms: u64) -> u64 {
        match self {
            Self::Agent(task) => task.elapsed_ms(now_ms),
            Self::Process(task) => task.age_ms(now_ms),
        }
    }
}

#[derive(Debug, Clone)]
pub struct TaskViewEntry {
    pub agent_id: String,
    pub row: DetailTaskRow,
}

#[derive(Debug, Clone)]
pub struct TaskViewGroup {
    pub agent_id: String,
    pub name: String,
    pub depth: usize,
    pub entries: Vec<DetailTaskRow>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackgroundTask {
    pub id: String,
    pub name: String,
    pub parent_session_id: String,
    pub child_session_id: String,
    pub status: BackgroundTaskStatus,
    /// Epoch milliseconds.
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub has_result: bool,
}

impl BackgroundTask {
    fn from_snapshot(value: &Value) -> Option<Self> {
        let id = str_field(value, "id")?.to_string();
        Some(Self {
            id,
            name: str_field(value, "name").unwrap_or("agent").to_string(),
            parent_session_id: str_field(value, "parentSessionId")
                .unwrap_or("")
                .to_string(),
            child_session_id: str_field(value, "childSessionId").unwrap_or("").to_string(),
            status: BackgroundTaskStatus::parse(str_field(value, "status").unwrap_or("running")),
            started_at: value.get("startedAt").and_then(Value::as_u64).unwrap_or(0),
            finished_at: value.get("finishedAt").and_then(Value::as_u64),
            has_result: value
                .get("hasResult")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    fn from_event(value: &Value, parent_session_id: &str) -> Option<Self> {
        let id = str_field(value, "taskId")?.to_string();
        Some(Self {
            id,
            name: str_field(value, "agentName").unwrap_or("agent").to_string(),
            parent_session_id: parent_session_id.to_string(),
            child_session_id: str_field(value, "childSessionId").unwrap_or("").to_string(),
            status: BackgroundTaskStatus::parse(str_field(value, "status").unwrap_or("running")),
            started_at: value.get("startedAt").and_then(Value::as_u64).unwrap_or(0),
            finished_at: value.get("finishedAt").and_then(Value::as_u64),
            // The event carries `result`/`error` only on terminal records.
            has_result: value.get("result").is_some() || value.get("error").is_some(),
        })
    }

    /// Live elapsed time for running tasks; total runtime for terminal ones.
    pub fn elapsed_ms(&self, now_ms: u64) -> u64 {
        let end = self.finished_at.unwrap_or(now_ms);
        end.saturating_sub(self.started_at)
    }
}

/// Compact relative age label: `now`, `12s`, `3m`, `2h`, `1d`.
pub fn format_task_age(ms: u64) -> String {
    let seconds = ms / 1_000;
    if seconds < 1 {
        return "now".to_string();
    }
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        return format!("{minutes}m");
    }
    let hours = minutes / 60;
    if hours < 24 {
        return format!("{hours}h");
    }
    format!("{}d", hours / 24)
}

#[derive(Debug, Clone)]
pub struct Approval {
    pub request_id: String,
    pub title: String,
    pub session_id: Option<String>,
    /// Kernel safety guard reason (critical-path rm / untraceable command), if any.
    pub guard_reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct UserInputOption {
    pub label: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone)]
pub struct UserInputState {
    pub request_id: String,
    pub session_id: Option<String>,
    pub header: Option<String>,
    pub question: String,
    pub options: Vec<UserInputOption>,
    pub allow_supplement: bool,
    pub selected: usize,
    pub composing: bool,
    pub draft: String,
    pub draft_cursor: usize,
}

impl UserInputState {
    fn from_json(value: &Value, session_id: Option<String>) -> Option<Self> {
        let request_id = str_field(value, "requestId")?.to_string();
        let question = str_field(value, "question")?.to_string();
        let options = value
            .get("options")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let label = match item {
                            Value::String(label) => Some(label.clone()),
                            Value::Object(_) => str_field(item, "label").map(str::to_string),
                            _ => None,
                        }?;
                        let description = item
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        Some(UserInputOption { label, description })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let allow_supplement = value
            .get("allowSupplement")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if options.is_empty() && !allow_supplement {
            return None;
        }
        Some(Self {
            request_id,
            session_id,
            header: str_field(value, "header").map(str::to_string),
            question,
            options,
            allow_supplement,
            selected: 0,
            composing: false,
            draft: String::new(),
            draft_cursor: 0,
        })
    }

    pub fn row_count(&self) -> usize {
        self.options.len() + usize::from(self.allow_supplement)
    }

    pub fn supplement_index(&self) -> Option<usize> {
        self.allow_supplement.then_some(self.options.len())
    }

    pub fn move_selection(&mut self, delta: i32) {
        let count = self.row_count();
        if count == 0 {
            return;
        }
        let next = if delta < 0 {
            (self.selected + count - 1) % count
        } else {
            (self.selected + 1) % count
        };
        self.selected = next;
        self.composing = false;
    }

    pub fn choose_digit(&mut self, digit: usize) -> bool {
        let index = digit.saturating_sub(1);
        if index >= self.row_count() {
            return false;
        }
        self.selected = index;
        true
    }

    pub fn begin_compose(&mut self) {
        if self.supplement_index().is_some() {
            if let Some(index) = self.supplement_index() {
                self.selected = index;
            }
            self.composing = true;
        }
    }

    pub fn insert_char(&mut self, c: char) {
        let byte = self.byte_cursor();
        self.draft.insert(byte, c);
        self.draft_cursor += 1;
    }

    pub fn backspace(&mut self) {
        if self.draft_cursor == 0 {
            return;
        }
        let mut chars = self.draft.chars().collect::<Vec<_>>();
        chars.remove(self.draft_cursor - 1);
        self.draft_cursor -= 1;
        self.draft = chars.into_iter().collect();
    }

    pub fn delete_forward(&mut self) {
        let count = self.draft.chars().count();
        if self.draft_cursor >= count {
            return;
        }
        let mut chars = self.draft.chars().collect::<Vec<_>>();
        chars.remove(self.draft_cursor);
        self.draft = chars.into_iter().collect();
    }

    pub fn move_cursor(&mut self, delta: isize) {
        let count = self.draft.chars().count();
        let next = if delta < 0 {
            self.draft_cursor.saturating_sub(delta.unsigned_abs())
        } else {
            (self.draft_cursor + delta as usize).min(count)
        };
        self.draft_cursor = next;
    }

    pub fn byte_cursor(&self) -> usize {
        self.draft
            .char_indices()
            .nth(self.draft_cursor)
            .map(|(index, _)| index)
            .unwrap_or(self.draft.len())
    }
}

/// Live compaction progress from the `session.compact` notification. Terminal
/// phases are rendered as persistent transcript rows instead of keeping the
/// strip; this state exists only while `start`/`summarizing` is in flight.
#[derive(Debug, Clone)]
pub struct CompactProgressState {
    pub phase: String,
    pub text: String,
    /// Estimated tokens of the summarizer source request (kernel heuristic).
    pub source_tokens: Option<u64>,
    /// Summary tokens streamed so far, an observable lower bound.
    pub output_tokens: Option<u64>,
    pub updated_at: Instant,
}

impl CompactProgressState {
    pub fn active(&self) -> bool {
        self.phase == "start" || self.phase == "summarizing"
    }
}

/// Formats a model for the status bar/intro. The kernel key is `provider/raw-id`;
/// attach info may instead supply the raw id and a separate provider field.
pub fn display_model(model: &str, provider: Option<&str>) -> String {
    if let Some(provider) = provider.filter(|value| !value.is_empty()) {
        return format!("[{provider}] {model}");
    }
    if let Some((provider, raw_id)) = model.split_once('/') {
        if !provider.is_empty() && !raw_id.is_empty() {
            return format!("[{provider}] {raw_id}");
        }
    }
    model.to_string()
}

pub struct App {
    pub cwd: String,
    pub model: Option<String>,
    pub model_provider: Option<String>,
    pub reasoning: Option<String>,
    pub context_limit: Option<u64>,
    pub compaction_ratio: Option<f64>,
    pub approval_mode: Option<String>,
    pub presentation: Option<String>,
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub cache_read: u64,
    pub cache_base: u64,
    pub timed_output: u64,
    pub output_generation_ms: u64,
    pub last_input_tokens: u64,
    pub started_at: Instant,
    pub session_id: String,
    pub last_seq: u64,
    pub rows: Vec<Row>,
    pub plan_steps: Vec<PlanStep>,
    latest_plan_call_id: Option<String>,
    pub call_names: HashMap<String, String>,
    pub running: bool,
    pub approvals: VecDeque<Approval>,
    pub approval_selected: usize,
    pub user_input: Option<UserInputState>,
    pub waiting_user_inputs: VecDeque<UserInputState>,
    pub input: String,
    pub cursor: usize,
    /// Number of wrapped transcript lines held above the latest line.
    pub backlog: usize,
    pub stream_text: String,
    pub stream_reasoning: String,
    pub tick: usize,
    pub should_exit: bool,
    pub mouse_capture: bool,
    pub last_ctrl_c: Option<Instant>,
    pub composer_x: u16,
    pub composer_y: u16,
    pub composer_width: u16,
    /// Final terminal-caret cell computed by the composer layout. The host
    /// positions/shows the real cursor after the frame flush so the visible
    /// caret never briefly lands on a diff cell (e.g. the moving shimmer).
    pub cursor_pos: Option<(u16, u16)>,
    pub composer_scroll: usize,
    pub composer_cursor_line: usize,
    pub composer_line_bounds: Vec<(usize, usize)>,
    pub selection_anchor: Option<usize>,
    pub expanded_blocks: HashSet<String>,
    pub block_regions: Vec<BlockRegion>,
    pub copy_regions: Vec<CopyRegion>,
    pub link_regions: Vec<LinkRegion>,
    pub copy_feedback: Option<CopyFeedback>,
    pub connection_status: Option<String>,
    /// In-flight compaction strip; terminal results become transcript rows.
    pub compact: Option<CompactProgressState>,
    pub upgrade_status: Option<String>,
    pub transcript_render_cache: Option<TranscriptRenderCache>,
    pub commands: Vec<Value>,
    /// Client-side slash commands that are not provided by the daemon
    /// (currently `/image`). Merged into the completion palette.
    client_commands: Vec<Value>,
    pub agents: Vec<Value>,
    pub command_index: usize,
    pub confirmed_command: Option<String>,
    /// Pending /approval allow-all line awaiting the confirmation modal.
    pub allow_all_confirm: Option<String>,
    /// Session-local acknowledgment of the allow-all warning dialog.
    pub allow_all_acknowledged: bool,
    /// 0 = sandboxed (recommended), 1 = full access.
    pub allow_all_confirm_selection: usize,
    pub command_input_waiters: Vec<u64>,
    pub command_menu: Option<Value>,
    pub menu_form: Option<MenuForm>,
    pub menu_form_cursor: Option<(u16, u16)>,
    pub menu_index: usize,
    pub menu_filter: String,
    /// Next instant at which a live menu should request its active tab again.
    pub menu_live_deadline: Option<Instant>,
    /// Poll interval advertised by the current live menu.
    pub menu_poll_ms: u64,
    /// Command RPC ids whose menu response is a background poll replacement.
    menu_poll_request_ids: HashSet<u64>,
    pub agent_picker_open: bool,
    /// Row 0 is main; rows 1..=panel_agents().len() are agents.
    pub agent_picker_index: usize,
    pub agent_panel_offset: usize,
    pub agent_panel_tab: String,
    /// Detached agent background records shown in the agent detail column.
    pub background_tasks: Vec<BackgroundTask>,
    /// Live shell/process tasks for the root session.
    pub process_tasks: Vec<ProcessTask>,
    /// Live shell/process tasks keyed by owner agent session id.
    pub agent_process_tasks: HashMap<String, Vec<ProcessTask>>,
    pub tasks_offset: usize,
    /// Master-detail focus: false = agent list, true = right task list.
    pub agent_detail_focus: bool,
    pub agent_detail_task: usize,
    /// Independent centered task tree overlay.
    pub task_view_open: bool,
    pub task_view_selection: usize,
    pub task_view_scroll: usize,
    pub task_view_anchor: Option<String>,
    pub task_view_close_rect: Option<ratatui::layout::Rect>,
    pub agent_history: Option<AgentHistoryView>,
    pending_agent_history: HashMap<u64, PendingAgentHistory>,
    pending_process_tasks: HashMap<u64, String>,
    pending_process_output: HashMap<u64, PendingAgentHistory>,
    /// `agent.send` RPC ids awaiting acknowledgement, with the drafted text to restore on error.
    pending_agent_sends: HashMap<u64, String>,
    /// Server advertised the `session.steer` capability (newer daemon).
    pub steer_capable: bool,
    /// Accepted inputs waiting to be claimed (steer) or sent next turn (queue),
    /// shown in the dock above the composer in acceptance order.
    pub pending_inputs: Vec<PendingInput>,
    /// Turn id/step of the turn currently running, used to label steer targets.
    pub current_turn_id: Option<String>,
    pub current_step: u64,
    /// `turn.submit`/`turn.steer` RPC ids awaiting acknowledgement, with draft to restore on error.
    pending_turn_sends: HashMap<u64, PendingTurnSend>,
    /// Images uploaded and staged for the next root-session submission.
    pub pending_attachments: Vec<PendingAttachment>,
    /// In-flight `attachment.put` requests keyed by RPC id.
    attachment_uploads: HashMap<u64, AttachmentUpload>,
    pending_tool_details: HashMap<u64, String>,
    tool_details_loaded: HashSet<String>,
    pub pending_commands: HashSet<u64>,
    pub running_tools: HashSet<String>,
    pub nested_tools: HashSet<String>,
    pub transcript_window_start: usize,
    pub transcript_origin_x: u16,
    pub transcript_origin_y: u16,
    pub transcript_lines: Vec<String>,
    /// Parallel to `transcript_lines`: soft-wrap/hard-break/code metadata for copy.
    pub transcript_meta: Vec<crate::markdown::TranscriptLineMeta>,
    /// Last laid-out transcript rectangle (for layout tests/hit-testing).
    pub transcript_rect: ratatui::layout::Rect,
    /// Reserved ask_human slot for the current frame, if visible.
    pub user_input_rect: Option<ratatui::layout::Rect>,
    pub transcript_selection_anchor: Option<(usize, u16)>,
    pub transcript_selection_head: Option<(usize, u16)>,
    pub reasoning_started_at: Option<Instant>,
    /// Count the complete stream, even as the preview drops old lines.
    pub stream_reasoning_bytes: usize,
    thinking_steps: ThinkingSteps,
    last_click_at: Option<Instant>,
    last_click_position: (u16, u16),
    click_count: u8,
    /// Installed custom avatar; `None` means the built-in pixel mascot.
    pub avatar: Option<crate::avatar::AvatarAsset>,
    /// High-resolution Kitty animation/PNG for the graphics overlay (if present).
    pub avatar_kitty: Option<crate::avatar::KittyAsset>,
    /// Desired Kitty placement (x, y, cols, rows) computed by the UI draw.
    pub kitty_rect: Option<(u16, u16, u16, u16)>,
    /// Last placement actually emitted (drives send/delete dedupe).
    pub kitty_sent: Option<(u16, u16, u16, u16)>,
    /// Whether the avatar header intersects the current transcript window.
    pub avatar_visible: bool,
    /// Frame index painted in the most recent draw (drives on-demand redraw).
    pub avatar_drawn_frame: Option<usize>,
    writer: Box<dyn std::io::Write + Send>,
    next_rpc_id: u64,
}

impl App {
    pub fn new<W: std::io::Write + Send + 'static>(cwd: String, writer: W, attach: Value) -> Self {
        let mut app = Self {
            cwd,
            model: None,
            model_provider: None,
            reasoning: None,
            context_limit: None,
            compaction_ratio: None,
            approval_mode: None,
            presentation: None,
            requests: 0,
            input_tokens: 0,
            output_tokens: 0,
            reasoning_tokens: 0,
            cache_read: 0,
            cache_base: 0,
            timed_output: 0,
            output_generation_ms: 0,
            last_input_tokens: 0,
            started_at: Instant::now(),
            session_id: String::new(),
            last_seq: 0,
            rows: Vec::new(),
            plan_steps: Vec::new(),
            latest_plan_call_id: None,
            call_names: HashMap::new(),
            running: false,
            approvals: VecDeque::new(),
            approval_selected: 0,
            user_input: None,
            waiting_user_inputs: VecDeque::new(),
            input: String::new(),
            cursor: 0,
            backlog: 0,
            stream_text: String::new(),
            stream_reasoning: String::new(),
            tick: 0,
            should_exit: false,
            mouse_capture: true,
            last_ctrl_c: None,
            composer_x: 0,
            composer_y: 0,
            composer_width: 0,
            cursor_pos: None,
            composer_scroll: 0,
            composer_cursor_line: 0,
            composer_line_bounds: Vec::new(),
            selection_anchor: None,
            expanded_blocks: HashSet::new(),
            block_regions: Vec::new(),
            copy_regions: Vec::new(),
            link_regions: Vec::new(),
            copy_feedback: None,
            connection_status: None,
            compact: None,
            upgrade_status: None,
            transcript_render_cache: None,
            commands: Vec::new(),
            client_commands: vec![
                json!({
                    "name": "image",
                    "description": "Attach local images (png/jpeg/webp/gif) to the next message",
                    "argumentHint": "<path> [path ...]",
                    "selection": "run",
                }),
                json!({
                    "name": "task-view",
                    "description": "Open the right-side task tree grouped by agent",
                    "selection": "run",
                }),
            ],
            agents: Vec::new(),
            running_tools: HashSet::new(),
            nested_tools: HashSet::new(),
            command_index: 0,
            confirmed_command: None,
            allow_all_confirm: None,
            allow_all_acknowledged: false,
            allow_all_confirm_selection: 0,
            command_input_waiters: Vec::new(),
            command_menu: None,
            menu_form: None,
            menu_form_cursor: None,
            menu_index: 0,
            menu_filter: String::new(),
            menu_live_deadline: None,
            menu_poll_ms: 1_000,
            menu_poll_request_ids: HashSet::new(),
            agent_picker_open: false,
            agent_picker_index: 0,
            agent_panel_offset: 0,
            agent_panel_tab: "subagents".to_string(),
            background_tasks: Vec::new(),
            process_tasks: Vec::new(),
            agent_process_tasks: HashMap::new(),
            tasks_offset: 0,
            agent_detail_focus: false,
            agent_detail_task: 0,
            task_view_open: false,
            task_view_selection: 0,
            task_view_scroll: 0,
            task_view_anchor: None,
            task_view_close_rect: None,
            agent_history: None,
            pending_agent_history: HashMap::new(),
            pending_process_tasks: HashMap::new(),
            pending_process_output: HashMap::new(),
            pending_agent_sends: HashMap::new(),
            steer_capable: false,
            pending_inputs: Vec::new(),
            current_turn_id: None,
            current_step: 0,
            pending_turn_sends: HashMap::new(),
            pending_attachments: Vec::new(),
            attachment_uploads: HashMap::new(),
            pending_tool_details: HashMap::new(),
            tool_details_loaded: HashSet::new(),
            pending_commands: HashSet::new(),
            transcript_window_start: 0,
            transcript_origin_x: 0,
            transcript_origin_y: 0,
            transcript_lines: Vec::new(),
            transcript_meta: Vec::new(),
            transcript_rect: ratatui::layout::Rect::default(),
            user_input_rect: None,
            transcript_selection_anchor: None,
            transcript_selection_head: None,
            reasoning_started_at: None,
            stream_reasoning_bytes: 0,
            thinking_steps: ThinkingSteps::default(),
            last_click_at: None,
            last_click_position: (0, 0),
            click_count: 0,
            avatar: None,
            avatar_kitty: None,
            kitty_rect: None,
            kitty_sent: None,
            avatar_visible: true,
            avatar_drawn_frame: None,
            writer: Box::new(writer),
            next_rpc_id: 100,
        };
        app.apply_attach(attach);
        let cwd_display = app.cwd.clone();
        app.push_line(format!("connected · cwd {cwd_display}"), Tone::Dim);
        app
    }

    pub fn model_display(&self) -> String {
        display_model(
            self.model.as_deref().unwrap_or("connecting…"),
            self.model_provider.as_deref(),
        )
    }

    fn prune_rows(&mut self) {
        if self.rows.len() > MAX_ROWS {
            let extra = self.rows.len() - MAX_ROWS;
            self.rows.drain(..extra);
        }
    }

    pub fn push_line(&mut self, text: impl Into<String>, tone: Tone) {
        let text = text.into();
        for line in text.lines() {
            self.rows.push(plain_row(line, tone));
        }
        if text.is_empty() {
            self.rows.push(plain_row(String::new(), tone));
        }
        self.prune_rows();
    }

    /// A submitted message is one logical transcript row even when it contains
    /// line breaks; splitting it would make the renderer insert a row gap
    /// between the copied lines.
    fn push_multiline_row(&mut self, text: impl Into<String>, tone: Tone) {
        self.rows.push(plain_row(text, tone));
        self.prune_rows();
    }

    pub fn handle_server_message(&mut self, message: Value) {
        if message.get("method").and_then(Value::as_str).is_none() {
            self.handle_rpc_response(message);
            return;
        }
        if let Some(error) = message.get("error") {
            self.push_line(format!("RPC error: {error}"), Tone::Error);
            return;
        }
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            return;
        };
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        match method {
            "session.event" => {
                if let Some(event) = params.get("event") {
                    self.apply_event(event);
                }
            }
            "session.delta" => {
                if let Some(text) = params.get("text").and_then(Value::as_str) {
                    self.stream_text.push_str(text);
                    self.backlog = 0;
                }
            }
            "session.reasoning" => {
                if let Some(text) = str_field(&params, "text") {
                    if self.reasoning_started_at.is_none() && !text.trim().is_empty() {
                        self.reasoning_started_at = Some(Instant::now());
                    }
                    self.stream_reasoning_bytes =
                        self.stream_reasoning_bytes.saturating_add(text.len());
                    self.stream_reasoning.push_str(text);
                    if self.stream_reasoning.len() > 12_000 {
                        let start = self.stream_reasoning.floor_char_boundary(4_000);
                        self.stream_reasoning.drain(..start);
                    }
                }
            }
            "session.compact" => self.apply_compact(params),
            "agent.changed" => {
                let change = params
                    .get("change")
                    .and_then(Value::as_str)
                    .unwrap_or("opened");
                if let Some(agent) = params.get("subagent").cloned() {
                    self.upsert_agent(agent, change);
                }
            }
            "session.processTasks" => {
                if params.get("sessionId").and_then(Value::as_str) == Some(self.session_id.as_str())
                {
                    self.process_tasks = params
                        .get("tasks")
                        .and_then(Value::as_array)
                        .map(|items| items.iter().filter_map(ProcessTask::from_value).collect())
                        .unwrap_or_default();
                }
            }
            "agent.processTasks" => {
                let for_session = params.get("sessionId").and_then(Value::as_str);
                if for_session.is_none_or(|id| id == self.session_id) {
                    if let Some(agent_id) = params
                        .get("subagent")
                        .and_then(|agent| agent.get("sessionId"))
                        .and_then(Value::as_str)
                    {
                        let tasks = params
                            .get("tasks")
                            .and_then(Value::as_array)
                            .map(|items| items.iter().filter_map(ProcessTask::from_value).collect())
                            .unwrap_or_default();
                        self.agent_process_tasks.insert(agent_id.to_string(), tasks);
                    }
                }
            }
            "server.upgrading" => {
                let version = params
                    .get("to")
                    .and_then(Value::as_str)
                    .unwrap_or("new version");
                self.upgrade_status = Some(format!("正在升级到 {version}，完成后自动重连…"));
                self.connection_status = None;
            }
            "agent.event" => {
                let for_session = params.get("sessionId").and_then(Value::as_str);
                if for_session.is_none_or(|id| id == self.session_id) {
                    if let Some(agent) = params.get("subagent").cloned() {
                        let event = params.get("event").cloned().unwrap_or(Value::Null);
                        self.apply_agent_event(agent, &event);
                    }
                }
            }
            _ => {}
        }
        self.prune_rows();
    }

    /// Handles ephemeral compaction progress. Active phases update the strip;
    /// terminal phases become visible transcript rows so success/failure survive
    /// the strip being cleared. A failed compaction never changes turn state here:
    /// the kernel already decides whether the turn can continue.
    fn apply_compact(&mut self, params: Value) {
        let progress = params.get("progress").cloned().unwrap_or(Value::Null);
        let phase = progress
            .get("phase")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let text = progress
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let source_tokens = progress.get("sourceTokens").and_then(Value::as_u64);
        let output_tokens = progress.get("outputTokens").and_then(Value::as_u64);
        match phase.as_str() {
            "done" => {
                self.push_line(format!("✓ Compaction complete — {text}"), Tone::Ok);
                self.compact = None;
            }
            "failed" => {
                self.push_line(format!("✗ Compaction failed — {text}"), Tone::Error);
                self.compact = None;
            }
            "skipped" => {
                self.push_line(format!("Compaction skipped — {text}"), Tone::Dim);
                self.compact = None;
            }
            "start" | "summarizing" => {
                let now = Instant::now();
                if let Some(state) = self.compact.as_mut() {
                    state.phase = phase;
                    if !text.is_empty() {
                        state.text = text;
                    }
                    state.source_tokens = source_tokens.or(state.source_tokens);
                    state.output_tokens = output_tokens.or(state.output_tokens);
                    state.updated_at = now;
                } else {
                    self.compact = Some(CompactProgressState {
                        phase,
                        text,
                        source_tokens,
                        output_tokens,
                        updated_at: now,
                    });
                }
            }
            _ => {}
        }
    }

    pub fn replace_writer<W: std::io::Write + Send + 'static>(&mut self, writer: W) {
        self.writer = Box::new(writer);
    }

    pub fn apply_reattach(&mut self, result: Value) {
        // Requests owned by the dead connection can never receive replies.
        self.pending_commands.clear();
        self.pending_tool_details.clear();
        self.pending_agent_history.clear();
        // In-flight uploads may have reached the daemon but their responses are
        // lost; their ids cannot be recovered, so drop the waiters. Completed
        // chips survive a same-session reconnect and remain submittable.
        self.attachment_uploads.clear();
        self.stream_text.clear();
        self.apply_attach(result);
    }

    fn clear_stream_reasoning(&mut self) {
        self.stream_reasoning.clear();
        self.stream_reasoning_bytes = 0;
        self.reasoning_started_at = None;
    }

    fn apply_attach(&mut self, result: Value) {
        self.clear_stream_reasoning();
        // Compaction progress is ephemeral and absent from replay; never carry a
        // stale strip across a reconnect/session switch.
        self.compact = None;
        // A reconnect may replay only the tail after the last usage event.
        if result.get("sessionId").and_then(Value::as_str) != Some(self.session_id.as_str())
            || result.get("snapshot").is_some_and(|v| !v.is_null())
        {
            self.thinking_steps.clear();
        }
        if let Some(subagents) = result.get("subagents").and_then(Value::as_array) {
            self.agents = subagents.clone();
        }
        let new_session_id = result
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        // Attachment refs are session-scoped on the daemon. A genuinely new or
        // switched session must not inherit staged images from the previous one.
        if !self.session_id.is_empty() && new_session_id != self.session_id {
            self.pending_inputs.clear();
            self.pending_attachments.clear();
            self.attachment_uploads.clear();
        }
        self.session_id = new_session_id;
        // Keep last_seq at zero while replaying attach events: apply_event uses it
        // for live-notification deduplication and would otherwise skip every event.
        self.last_seq = 0;
        self.running = result.get("state").and_then(Value::as_str) == Some("running");
        if let Some(info) = result.get("info") {
            self.model = info
                .get("model")
                .and_then(Value::as_str)
                .map(str::to_string);
            self.model_provider = info
                .get("modelProvider")
                .and_then(Value::as_str)
                .map(str::to_string);
            self.reasoning = Some(
                info.get("reasoning")
                    .and_then(Value::as_str)
                    .unwrap_or("default")
                    .to_string(),
            );
            self.context_limit = info
                .get("contextLimit")
                .and_then(Value::as_u64)
                .or_else(|| info.get("contextWindow").and_then(Value::as_u64));
            self.compaction_ratio = info.get("compactionTriggerRatio").and_then(Value::as_f64);
            self.approval_mode = info
                .get("approval")
                .and_then(|approval| approval.get("mode"))
                .and_then(Value::as_str)
                .map(str::to_string);
            self.presentation = info
                .get("presentation")
                .and_then(Value::as_str)
                .map(str::to_string);
        }

        let mut replayed_events = false;
        if let Some(snapshot) = result.get("snapshot").filter(|v| !v.is_null()) {
            self.pending_inputs
                .retain(|item| !matches!(item.kind, PendingKind::Notification(_)));
            if let Some(pending) = snapshot
                .get("pendingNotifications")
                .and_then(Value::as_array)
            {
                self.pending_inputs
                    .extend(pending.iter().filter_map(PendingInput::notification));
            }
            // The snapshot is authoritative for the session's durable task
            // records; an absent field (older daemon) yields an empty list.
            self.background_tasks = snapshot
                .get("backgroundTasks")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(BackgroundTask::from_snapshot)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            self.clamp_task_offset();
            self.process_tasks = snapshot
                .get("processTasks")
                .and_then(Value::as_array)
                .map(|items| items.iter().filter_map(ProcessTask::from_value).collect())
                .unwrap_or_default();
            if let Some(usage) = snapshot.get("usage") {
                self.apply_usage(usage);
            }
            if let Some(items) = snapshot.get("transcript").and_then(Value::as_array) {
                let mut plan_restore_id = None;
                let mut snapshot_rows = items
                    .iter()
                    .flat_map(Self::rows_from_snapshot_item)
                    .collect::<Vec<_>>();
                if snapshot_rows.len() > RESUME_HISTORY_ROW_LIMIT {
                    let omit = snapshot_rows.len() - RESUME_HISTORY_ROW_LIMIT;
                    snapshot_rows.drain(..omit);
                    snapshot_rows.insert(
                        0,
                        Row {
                            text: format!(
                                "… omitted {omit} older transcript entries; the complete session remains in the local event log"
                            ),
                            tone: Tone::Dim,
                            kind: RowKind::Plain,
                            block_id: None,
                            duration_ms: None,
                        },
                    );
                }
                self.rows = snapshot_rows;
                for item in items {
                    if item.get("kind").and_then(Value::as_str) != Some("tool") {
                        continue;
                    }
                    let call_id = item.get("callId").and_then(Value::as_str).unwrap_or("");
                    let name = item.get("name").and_then(Value::as_str).unwrap_or("tool");
                    if name == "update_plan" && !call_id.is_empty() {
                        plan_restore_id = Some(call_id.to_string());
                        self.call_names
                            .insert(call_id.to_string(), name.to_string());
                    }
                    if item.get("status").and_then(Value::as_str) == Some("pending")
                        && !call_id.is_empty()
                    {
                        self.running_tools.insert(call_id.to_string());
                    }
                }
                if self.running {
                    if let Some(call_id) = plan_restore_id {
                        self.latest_plan_call_id = Some(call_id.clone());
                        self.request_tool_details(&call_id);
                    }
                }
            }
            if let Some(approvals) = snapshot.get("pendingApprovals").and_then(Value::as_array) {
                for approval in approvals {
                    self.enqueue_approval(Approval {
                        request_id: str_field(approval, "requestId")
                            .unwrap_or_default()
                            .to_string(),
                        title: format!(
                            "{} {}",
                            str_field(approval, "name").unwrap_or("tool"),
                            preview(approval.get("args").unwrap_or(&Value::Null), 100)
                        ),
                        session_id: None,
                        guard_reason: guard_reason_from(approval),
                    });
                }
            }
            if let Some(inputs) = snapshot.get("pendingUserInputs").and_then(Value::as_array) {
                for input in inputs {
                    if let Some(state) = UserInputState::from_json(input, None) {
                        self.enqueue_user_input(state);
                    }
                }
            }
        } else if let Some(events) = result.get("events").and_then(Value::as_array) {
            replayed_events = true;
            for event in events {
                self.apply_event(event);
            }
        }
        self.last_seq = result
            .get("lastSeq")
            .and_then(Value::as_u64)
            .unwrap_or(self.last_seq);
        if replayed_events {
            let replayed_tool_ids = self
                .rows
                .iter()
                .filter(|row| row.kind == RowKind::Tool)
                .filter_map(|row| row.block_id.clone())
                .collect::<Vec<_>>();
            self.tool_details_loaded.extend(replayed_tool_ids);
        }

        let agents = self.agents.clone();
        for agent in &agents {
            let agent_id = Self::agent_id(agent).to_string();
            let agent_name = Self::agent_reference(agent)
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            if let Some(approvals) = agent.pointer("/pendingApprovals").and_then(Value::as_array) {
                for approval in approvals {
                    self.enqueue_approval(Approval {
                        request_id: str_field(approval, "requestId")
                            .unwrap_or_default()
                            .to_string(),
                        title: format!(
                            "[{agent_name}] {} {}",
                            str_field(approval, "name").unwrap_or("tool"),
                            preview(approval.get("args").unwrap_or(&Value::Null), 100)
                        ),
                        session_id: Some(agent_id.clone()),
                        guard_reason: guard_reason_from(approval),
                    });
                }
            }
            if let Some(inputs) = agent
                .pointer("/pendingUserInputs")
                .and_then(Value::as_array)
            {
                for input in inputs {
                    if let Some(state) = UserInputState::from_json(input, Some(agent_id.clone())) {
                        self.enqueue_user_input(state);
                    }
                }
            }
        }
        self.prune_rows();
    }

    fn apply_usage(&mut self, usage: &Value) {
        self.requests = usage
            .get("requests")
            .and_then(Value::as_u64)
            .unwrap_or(self.requests);
        self.input_tokens = usage.get("input").and_then(Value::as_u64).unwrap_or(0);
        self.output_tokens = usage.get("output").and_then(Value::as_u64).unwrap_or(0);
        self.reasoning_tokens = usage.get("reasoning").and_then(Value::as_u64).unwrap_or(0);
        self.cache_read = usage.get("cached").and_then(Value::as_u64).unwrap_or(0);
        self.cache_base = usage.get("cacheBase").and_then(Value::as_u64).unwrap_or(0);
        self.timed_output = usage
            .get("timedOutput")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        self.output_generation_ms = usage
            .get("outputGenerationMs")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        self.last_input_tokens = usage.get("lastInput").and_then(Value::as_u64).unwrap_or(0);
    }

    fn record_usage(&mut self, usage: &Value, timing: Option<&Value>) {
        self.requests += 1;
        let input = usage.get("input").and_then(Value::as_u64).unwrap_or(0);
        let output = usage.get("output").and_then(Value::as_u64).unwrap_or(0);
        self.input_tokens += input;
        self.last_input_tokens = input;
        self.output_tokens += output;
        self.reasoning_tokens += usage.get("reasoning").and_then(Value::as_u64).unwrap_or(0);
        if let Some(cached) = usage.get("cached").and_then(Value::as_u64) {
            self.cache_read += cached;
            self.cache_base += input;
        }
        // Pair output with its measured window only for positive windows, so
        // legacy events without timing never inflate the session speed.
        if let Some(generation_ms) = timing
            .and_then(|t| t.get("generationMs"))
            .and_then(Value::as_u64)
            .filter(|ms| *ms > 0)
        {
            self.timed_output += output;
            self.output_generation_ms += generation_ms;
        }
    }

    fn rows_from_snapshot_item(item: &Value) -> Vec<Row> {
        match item.get("kind").and_then(Value::as_str) {
            Some("notification") => delivered_notification(
                &notification_label(item),
                str_field(item, "text").unwrap_or_default(),
            ),
            Some("user") => plain_rows(
                format!(
                    "❯ {}",
                    item.get("text").and_then(Value::as_str).unwrap_or("")
                ),
                Tone::User,
            ),
            Some("assistant") => {
                let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                if text.is_empty() {
                    Vec::new()
                } else {
                    vec![Row {
                        text: text.to_string(),
                        tone: Tone::Normal,
                        kind: RowKind::Markdown,
                        block_id: None,
                        duration_ms: None,
                    }]
                }
            }
            Some("tool") => {
                let status = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("pending");
                let name = item.get("name").and_then(Value::as_str).unwrap_or("tool");
                let summary = item.get("summary").and_then(Value::as_str).unwrap_or("");
                let call_id = item
                    .get("callId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                // Compact snapshots keep one summary. Completed calls put the result
                // summary here and omit args; use a placeholder so expanding either
                // section lazily loads the full requested/result events by callId.
                let text = if status == "pending" {
                    format!("⏺ {name} {summary}")
                } else {
                    format!("⏺ {name} loading params…\n⎿ {status} {summary}")
                };
                vec![Row {
                    text,
                    tone: Tone::Tool,
                    kind: RowKind::Tool,
                    block_id: if call_id.is_empty() {
                        None
                    } else {
                        Some(call_id)
                    },
                    duration_ms: None,
                }]
            }
            Some("turn") => plain_rows(
                format!(
                    "⚠ {}: {}",
                    item.get("outcome")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown"),
                    item.get("detail").and_then(Value::as_str).unwrap_or("")
                ),
                Tone::Warn,
            ),
            _ => Vec::new(),
        }
    }

    /// Renders the immediate (non-deferred) echo of an accepted input, adding
    /// one dim line per image when the message carried attachments.
    fn push_accepted_user_echo(&mut self, text: &str, image_names: &[String]) {
        if text.is_empty() && !image_names.is_empty() {
            self.push_multiline_row(format!("❯ 📎 {}", image_names.join(", ")), Tone::User);
            return;
        }
        self.push_multiline_row(format!("❯ {text}"), Tone::User);
        for name in image_names {
            self.push_line(format!("   📎 {name}"), Tone::Dim);
        }
    }

    /// Returns whether a user steer was injected (notifications never get the steer footer).
    fn deliver_pending_inputs(&mut self, event: &Value, steered: bool) -> bool {
        let mut user_steered = false;
        for id in input_ids(event) {
            let Some(pos) = self.pending_inputs.iter().position(|item| item.id == id) else {
                continue;
            };
            let item = self.pending_inputs.remove(pos);
            match &item.kind {
                PendingKind::Notification(label) => {
                    self.rows.extend(delivered_notification(label, &item.text))
                }
                _ if steered => {
                    self.push_multiline_row(format!("↳ {}", item.display_text()), Tone::Steer);
                    user_steered = true;
                }
                _ => self.push_multiline_row(format!("❯ {}", item.display_text()), Tone::User),
            }
        }
        self.prune_rows();
        user_steered
    }

    fn apply_event(&mut self, event: &Value) {
        let seq = event.get("seq").and_then(Value::as_u64).unwrap_or(0);
        if seq != 0 && seq <= self.last_seq {
            return;
        }
        if seq > self.last_seq {
            self.last_seq = seq;
        }

        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        if let Some(row) = thinking_row(
            &mut self.thinking_steps,
            event,
            kind,
            self.reasoning_started_at,
        ) {
            self.rows.push(row);
        }
        match kind {
            "model/usage" => {
                if let Some(usage) = event.get("usage") {
                    self.record_usage(usage, event.get("timing"));
                }
            }
            "model/changed" => {
                if let Some(model) = event.get("model").and_then(Value::as_str) {
                    // New events store the stable `provider/raw-id` key. Keep the
                    // raw id in `model` and the provider separately for display.
                    let (raw_model, key_provider) = match model.split_once('/') {
                        Some((provider, raw_id)) if !provider.is_empty() && !raw_id.is_empty() => {
                            (raw_id.to_string(), Some(provider.to_string()))
                        }
                        _ => (model.to_string(), None),
                    };
                    self.model = Some(raw_model);
                    self.model_provider = event
                        .get("provider")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or(key_provider);
                }
                if let Some(effort) = event.get("effort") {
                    self.reasoning = Some(
                        effort
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| "default".to_string()),
                    );
                } else if let Some(reasoning) = event.get("reasoning").and_then(Value::as_str) {
                    self.reasoning = Some(reasoning.to_string());
                }
                if let Some(window) = event.get("contextWindow").and_then(Value::as_u64) {
                    self.context_limit = Some(window);
                }
            }
            "presentation/changed" => {
                if let Some(presentation) = event.get("presentation").and_then(Value::as_str) {
                    self.presentation = Some(presentation.to_string());
                }
            }
            "input/accepted" if is_notification(event) => {
                if let Some(input) = PendingInput::notification(event) {
                    self.pending_inputs.push(input);
                }
            }
            "input/accepted" => {
                let input_id = event
                    .get("inputId")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let text = event
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let image_names = event
                    .get("attachments")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|attachment| {
                                attachment
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let is_steer = event.get("intent").and_then(Value::as_str) == Some("steer");
                // While a turn is running, every new input is pending: steer is
                // claimed at a boundary (dock → current turn), anything else is a
                // next-turn queue (dock → after completion). Idle input is shown
                // immediately as before.
                let deferred = is_steer || self.running;
                if deferred {
                    if let Some(id) = input_id {
                        self.pending_inputs.push(PendingInput {
                            id,
                            text: text.clone(),
                            kind: if is_steer {
                                PendingKind::Steer
                            } else {
                                PendingKind::Queue
                            },
                            turn_id: if is_steer {
                                self.current_turn_id.clone()
                            } else {
                                None
                            },
                            image_names: image_names.clone(),
                        });
                    }
                }
                if !self.command_input_waiters.is_empty() {
                    self.command_input_waiters.remove(0);
                } else if !deferred {
                    self.push_accepted_user_echo(&text, &image_names);
                }
            }
            "turn/steered" => {
                let turn_short = event
                    .get("turnId")
                    .and_then(Value::as_str)
                    .map(PendingInput::short_turn_id)
                    .unwrap_or_default();
                if self.deliver_pending_inputs(event, true) {
                    self.push_line(
                        format!("   └ 已注入当前 turn {turn_short} · 下一步模型请求生效"),
                        Tone::Dim,
                    );
                }
            }
            "turn/started" => {
                self.running = true;
                self.backlog = 0;
                self.plan_steps.clear();
                self.latest_plan_call_id = None;
                self.current_step = 0;
                if let Some(turn) = event.get("turnId").and_then(Value::as_str) {
                    self.current_turn_id = Some(turn.to_string());
                }
                self.deliver_pending_inputs(event, false);
            }
            "step/started" => {
                self.clear_stream_reasoning();
                if self.current_turn_id.as_deref() == str_field(event, "turnId") {
                    self.current_step = event.get("step").and_then(Value::as_u64).unwrap_or(0);
                }
            }
            "turn/completed" => {
                self.running = false;
                self.plan_steps.clear();
                self.latest_plan_call_id = None;
                self.stream_text.clear();
                self.clear_stream_reasoning();
                if let Some(outcome) = event.get("outcome") {
                    let status = outcome
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    if status == "failed" {
                        self.push_line(
                            format!(
                                "✗ turn failed: {}",
                                outcome.get("error").and_then(Value::as_str).unwrap_or("")
                            ),
                            Tone::Error,
                        );
                    } else if status == "interrupted" {
                        self.push_line("⚠ interrupted", Tone::Warn);
                    }
                }
            }
            "model/message" => {
                self.stream_text.clear();
                self.clear_stream_reasoning();
                if let Some(message) = event.get("message") {
                    let text = message.get("text").and_then(Value::as_str).unwrap_or("");
                    if !text.trim().is_empty() {
                        self.rows.push(Row {
                            text: text.to_string(),
                            tone: Tone::Normal,
                            kind: RowKind::Markdown,
                            block_id: None,
                            duration_ms: None,
                        });
                    }
                }
            }
            "model/attempt" => {
                // A retry streams the answer again from the start.
                self.stream_text.clear();
                self.clear_stream_reasoning();
                self.push_line(
                    format!(
                        "✗ model error: {}",
                        event.get("error").and_then(Value::as_str).unwrap_or("")
                    ),
                    Tone::Error,
                );
            }
            "tool/requested" => {
                let call_id = str_field(event, "callId").unwrap_or_default().to_string();
                let name = str_field(event, "name").unwrap_or("tool").to_string();
                self.call_names.insert(call_id.clone(), name.clone());
                self.note_plan_request(&call_id, &name, event.get("args"));
                self.running_tools.insert(call_id.clone());
                if event.get("parent").and_then(Value::as_str).is_some() {
                    self.nested_tools.insert(call_id.clone());
                }
                self.rows.push(Row {
                    text: format!(
                        "⏺ {name} {}",
                        preview(event.get("args").unwrap_or(&Value::Null), 4_000)
                    ),
                    tone: Tone::Tool,
                    kind: RowKind::Tool,
                    block_id: Some(call_id),
                    duration_ms: None,
                });
            }
            "tool/result" => {
                let call_id = str_field(event, "callId").unwrap_or_default().to_string();
                self.running_tools.remove(&call_id);
                let name = self
                    .call_names
                    .get(&call_id)
                    .cloned()
                    .unwrap_or_else(|| "tool".into());
                let result = event.get("result").cloned().unwrap_or(Value::Null);
                let status = result
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                if status == "ok" {
                    self.note_plan_result(&call_id, &name, result.get("output"));
                }
                let summary = if status == "ok" {
                    format!(
                        "⎿ ok {}",
                        preview(result.get("output").unwrap_or(&Value::Null), 20_000)
                    )
                } else {
                    format!(
                        "⎿ {} {}",
                        result
                            .get("code")
                            .and_then(Value::as_str)
                            .unwrap_or("error"),
                        result.get("message").and_then(Value::as_str).unwrap_or("")
                    )
                };
                if let Some(row) = self.rows.iter_mut().rev().find(|row| {
                    row.kind == RowKind::Tool && row.block_id.as_deref() == Some(call_id.as_str())
                }) {
                    row.text.push('\n');
                    row.text.push_str(&summary);
                } else {
                    self.rows.push(Row {
                        text: format!("⏺ {name}\n{summary}"),
                        tone: if status == "ok" {
                            Tone::Ok
                        } else {
                            Tone::Error
                        },
                        kind: RowKind::Tool,
                        block_id: Some(call_id),
                        duration_ms: None,
                    });
                }
            }
            "approval/requested" => {
                self.enqueue_approval(Approval {
                    request_id: str_field(event, "requestId")
                        .unwrap_or_default()
                        .to_string(),
                    title: format!(
                        "{} {}",
                        str_field(event, "name").unwrap_or("tool"),
                        preview(event.get("args").unwrap_or(&Value::Null), 140)
                    ),
                    session_id: None,
                    guard_reason: guard_reason_from(event),
                });
            }
            "approval/resolved" => {
                let id = str_field(event, "requestId").unwrap_or_default();
                self.resolve_approval(id);
                let decision = match str_field(event, "decision").unwrap_or("resolved") {
                    "allow" => "allowed",
                    "deny" => "denied",
                    other => other,
                };
                let by = str_field(event, "by").unwrap_or("unknown");
                let call_id = str_field(event, "callId").unwrap_or_default();
                let approval_line = format!("⎿ {decision} by {by}");
                if let Some(row) = self.rows.iter_mut().rev().find(|row| {
                    row.kind == RowKind::Tool && row.block_id.as_deref() == Some(call_id)
                }) {
                    let first_line_end = row.text.find('\n').unwrap_or(row.text.len());
                    row.text
                        .insert_str(first_line_end, &format!("\n{approval_line}"));
                } else {
                    self.push_line(approval_line, Tone::Dim);
                }
            }
            "user-input/requested" => {
                if let Some(state) = UserInputState::from_json(event, None) {
                    self.enqueue_user_input(state);
                }
            }
            "user-input/resolved" => {
                let id = str_field(event, "requestId").unwrap_or_default();
                self.resolve_user_input(id);
            }
            "background/task" => self.apply_background_task(event),
            "session/resumed" => self.push_line("· session resumed", Tone::Dim),
            _ => {}
        }
    }

    /// Upserts a lifecycle record from a parent-log `background/task` event.
    /// Snapshot records use `name`; events use `agentName` and omit the parent.
    fn apply_background_task(&mut self, event: &Value) {
        let Some(task) = BackgroundTask::from_event(event, &self.session_id) else {
            return;
        };
        if let Some(existing) = self
            .background_tasks
            .iter_mut()
            .find(|item| item.id == task.id)
        {
            *existing = task;
        } else {
            self.background_tasks.push(task);
        }
        self.clamp_task_offset();
    }

    pub fn insert_char(&mut self, c: char) {
        self.delete_selected_range();
        let byte = self.byte_cursor();
        self.input.insert(byte, c);
        self.cursor += 1;
        self.command_index = 0;
    }

    pub fn insert_paste(&mut self, text: &str) {
        for ch in text.chars() {
            self.insert_char(ch);
        }
    }

    pub fn backspace(&mut self) {
        if self.delete_selected_range() {
            return;
        }
        let end_byte = self.byte_cursor();
        if end_byte == 0 {
            return;
        }
        let Some(grapheme) = self.input[..end_byte].graphemes(true).next_back() else {
            return;
        };
        let start_byte = end_byte - grapheme.len();
        self.input.drain(start_byte..end_byte);
        self.cursor = self.input[..start_byte].chars().count();
        self.command_index = 0;
    }

    pub fn delete(&mut self) {
        let start_byte = self.byte_cursor();
        let Some(grapheme) = self.input[start_byte..].graphemes(true).next() else {
            return;
        };
        let end_byte = start_byte + grapheme.len();
        self.input.drain(start_byte..end_byte);
        self.command_index = 0;
    }

    pub fn move_left(&mut self) {
        let byte = self.byte_cursor();
        if byte == 0 {
            self.cursor = 0;
            return;
        }
        if let Some(grapheme) = self.input[..byte].graphemes(true).next_back() {
            let new_byte = byte - grapheme.len();
            self.cursor = self.input[..new_byte].chars().count();
        }
    }

    pub fn move_right(&mut self) {
        let byte = self.byte_cursor();
        if let Some(grapheme) = self.input[byte..].graphemes(true).next() {
            let new_byte = byte + grapheme.len();
            self.cursor = self.input[..new_byte].chars().count();
        } else {
            self.cursor = self.input.chars().count();
        }
    }

    pub fn move_home(&mut self) {
        self.cursor = 0;
    }

    pub fn move_end(&mut self) {
        self.cursor = self.input.chars().count();
    }

    pub fn move_word_left(&mut self) {
        let chars = self.input.chars().collect::<Vec<_>>();
        let mut cursor = self.cursor.min(chars.len());
        while cursor > 0 && chars[cursor - 1].is_whitespace() {
            cursor -= 1;
        }
        while cursor > 0 && !chars[cursor - 1].is_whitespace() {
            cursor -= 1;
        }
        self.cursor = cursor;
    }

    pub fn move_word_right(&mut self) {
        let chars = self.input.chars().collect::<Vec<_>>();
        let mut cursor = self.cursor.min(chars.len());
        while cursor < chars.len() && chars[cursor].is_whitespace() {
            cursor += 1;
        }
        while cursor < chars.len() && !chars[cursor].is_whitespace() {
            cursor += 1;
        }
        self.cursor = cursor;
    }

    /// Moves the cursor between visually wrapped composer rows while preserving display column.
    pub fn move_visual_line(&mut self, delta: isize) {
        if self.composer_line_bounds.is_empty() {
            return;
        }
        let current = self
            .composer_line_bounds
            .iter()
            .rposition(|(start, end)| self.cursor >= *start && self.cursor <= *end)
            .unwrap_or(self.composer_cursor_line);
        let target = (current as isize + delta)
            .clamp(0, self.composer_line_bounds.len() as isize - 1) as usize;
        if target == current {
            return;
        }

        let current_col = self.visual_column(current);
        let (start, end) = self.composer_line_bounds[target];
        let mut offset = 0usize;
        let mut width = 0usize;
        for (index, ch) in self.input.chars().skip(start).take(end - start).enumerate() {
            let char_width = ch.width().unwrap_or(0);
            if width + char_width > current_col {
                break;
            }
            width += char_width;
            offset = index + 1;
        }
        self.cursor = start + offset;
    }

    pub fn begin_transcript_selection(&mut self, column: u16, row: u16) {
        if let Some(point) = self.transcript_point(column, row) {
            self.transcript_selection_anchor = Some(point);
            self.transcript_selection_head = Some(point);
        }
    }

    pub fn extend_transcript_selection(&mut self, column: u16, row: u16) {
        if self.transcript_selection_anchor.is_none() {
            self.begin_transcript_selection(column, row);
            return;
        }
        if let Some(point) = self.transcript_point(column, row) {
            self.transcript_selection_head = Some(point);
        }
    }

    pub fn selected_copy_text(&self) -> Option<String> {
        self.selected_transcript_text()
            .or_else(|| self.selected_text())
    }

    pub fn selected_transcript_text(&self) -> Option<String> {
        let anchor = self.transcript_selection_anchor?;
        let head = self.transcript_selection_head?;
        if anchor == head {
            return None;
        }
        let (start, end) = if anchor <= head {
            (anchor, head)
        } else {
            (head, anchor)
        };
        let lines = &self.transcript_lines;
        if start.0 >= lines.len() {
            return None;
        }

        // Mouse columns are terminal cells; wide glyphs occupy two cells.
        // Map a cell column to a char boundary without ever splitting a wide
        // glyph: the start boundary includes a glyph whose cells touch the
        // selection start, the end boundary includes one whose first cell is
        // before the exclusive end column.
        let start_index = |line: &str, column: u16| -> usize {
            let target = usize::from(column);
            let mut cell = 0usize;
            let mut index = 0usize;
            for ch in line.chars() {
                let char_width = UnicodeWidthChar::width(ch).unwrap_or(0);
                if target < cell.saturating_add(char_width) {
                    return index;
                }
                cell = cell.saturating_add(char_width);
                index += 1;
            }
            index.min(line.chars().count())
        };
        let end_index = |line: &str, column: u16| -> usize {
            let target = usize::from(column);
            let mut cell = 0usize;
            let mut index = 0usize;
            for ch in line.chars() {
                let char_width = UnicodeWidthChar::width(ch).unwrap_or(0);
                if cell >= target {
                    break;
                }
                cell = cell.saturating_add(char_width);
                index += 1;
            }
            index.min(line.chars().count())
        };

        let meta = &self.transcript_meta;
        let meta_at = |index: usize| meta.get(index).copied().unwrap_or_default();
        let char_count = |line: &str| line.chars().count();

        // Reconstruct the copied text from the selected cell range. The
        // per-line metadata decides whether a boundary is a real newline or a
        // soft wrap that must be joined back into the logical line.
        let last_index = end.0.min(lines.len().saturating_sub(1));
        let mut text = String::new();
        let mut has_previous = false;
        for line_index in start.0..=last_index {
            let Some(line) = lines.get(line_index) else {
                continue;
            };
            let (from, to) = if start.0 == end.0 {
                let from = start_index(line, start.1);
                let to = end_index(line, end.1).max(from);
                (from, to)
            } else if line_index == start.0 {
                (start_index(line, start.1), char_count(line))
            } else if line_index == end.0 {
                (0, end_index(line, end.1))
            } else {
                (0, char_count(line))
            };

            let mut fragment: String = line
                .chars()
                .skip(from)
                .take(to.saturating_sub(from))
                .collect();
            let line_meta = meta_at(line_index);
            if line_meta.code && from == 0 && fragment.starts_with(' ') {
                // Code lines carry one leading background-padding cell that is
                // not part of the source; remove only that single space so
                // intentional indentation is preserved.
                fragment.remove(0);
            }

            if has_previous {
                match meta_at(line_index - 1).join {
                    crate::markdown::LineJoin::Hard => text.push('\n'),
                    crate::markdown::LineJoin::SoftSpace => text.push(' '),
                    crate::markdown::LineJoin::SoftGlue => {}
                }
            }
            text.push_str(&fragment);
            has_previous = true;
        }
        (!text.trim().is_empty()).then_some(text)
    }

    fn transcript_point(&self, column: u16, row: u16) -> Option<(usize, u16)> {
        let relative_row = usize::from(row.checked_sub(self.transcript_origin_y)?);
        let line = self.transcript_window_start.saturating_add(relative_row);
        if line >= self.transcript_lines.len() {
            return None;
        }
        let x = column.saturating_sub(self.transcript_origin_x);
        Some((line, x))
    }

    pub fn agent_reference(agent: &Value) -> &Value {
        agent.get("subagent").unwrap_or(agent)
    }

    pub fn agent_id(agent: &Value) -> &str {
        Self::agent_reference(agent)
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("")
    }

    pub fn agent_tab(agent: &Value) -> &'static str {
        if Self::agent_reference(agent)
            .get("kind")
            .and_then(Value::as_str)
            == Some("agent")
        {
            "agents"
        } else {
            "subagents"
        }
    }

    pub fn panel_agents(&self) -> Vec<&Value> {
        self.agents
            .iter()
            .filter(|agent| Self::agent_tab(agent) == self.agent_panel_tab)
            .collect()
    }

    pub fn panel_count(&self) -> usize {
        self.panel_agents().len()
    }

    pub fn has_agent_panel(&self) -> bool {
        !self.agents.is_empty()
    }

    pub fn has_running_tasks(&self) -> bool {
        self.background_tasks
            .iter()
            .any(|task| task.status == BackgroundTaskStatus::Running)
            || self.process_tasks.iter().any(ProcessTask::is_running)
            || self
                .agent_process_tasks
                .values()
                .any(|tasks| tasks.iter().any(ProcessTask::is_running))
    }

    /// Running tasks started by the root `main` session: local shell/process
    /// tasks plus detached background agent runs. Tasks owned by a nested
    /// agent stay in that agent's task group and do not force the bottom agent
    /// panel open.
    pub fn main_running_tasks(&self) -> Vec<DetailTaskRow> {
        let mut tasks: Vec<DetailTaskRow> = self
            .process_tasks_for(&self.session_id)
            .into_iter()
            .filter(ProcessTask::is_running)
            .map(DetailTaskRow::Process)
            .collect();
        tasks.extend(
            self.background_tasks
                .iter()
                .filter(|task| {
                    task.status == BackgroundTaskStatus::Running
                        && task.parent_session_id == self.session_id
                })
                .cloned()
                .map(DetailTaskRow::Agent),
        );
        tasks.sort_by_key(|row| match row {
            DetailTaskRow::Agent(task) => task.started_at,
            DetailTaskRow::Process(task) => task.started_at,
        });
        tasks
    }

    /// Tasks owned by an agent session: its own detached run plus runs it spawned.
    pub fn detail_tasks(&self, agent_id: &str) -> Vec<&BackgroundTask> {
        self.background_tasks
            .iter()
            .filter(|task| task.child_session_id == agent_id || task.parent_session_id == agent_id)
            .collect()
    }

    pub fn clamp_task_offset(&mut self) {
        let max_offset = self.background_tasks.len().saturating_sub(1);
        self.tasks_offset = self.tasks_offset.min(max_offset);
    }

    pub fn process_tasks_for(&self, agent_id: &str) -> Vec<ProcessTask> {
        if agent_id == self.session_id {
            self.process_tasks.clone()
        } else {
            self.agent_process_tasks
                .get(agent_id)
                .cloned()
                .unwrap_or_default()
        }
    }

    pub fn detail_rows(&self, agent_id: &str) -> Vec<DetailTaskRow> {
        let mut rows = self
            .detail_tasks(agent_id)
            .into_iter()
            .map(|task| DetailTaskRow::Agent(task.clone()))
            .collect::<Vec<_>>();
        rows.extend(
            self.process_tasks_for(agent_id)
                .into_iter()
                .map(DetailTaskRow::Process),
        );
        rows.sort_by_key(|row| match row {
            DetailTaskRow::Agent(task) => task.started_at,
            DetailTaskRow::Process(task) => task.started_at,
        });
        rows
    }

    pub fn task_view_groups(&self) -> Vec<TaskViewGroup> {
        let mut groups: Vec<TaskViewGroup> = Vec::new();
        let mut seen = HashSet::new();
        let add_group = |groups: &mut Vec<TaskViewGroup>,
                         seen: &mut HashSet<String>,
                         id: String,
                         name: String,
                         depth: usize| {
            if seen.insert(id.clone()) {
                groups.push(TaskViewGroup {
                    agent_id: id,
                    name,
                    depth,
                    entries: Vec::new(),
                });
            }
        };

        if !self.session_id.is_empty() {
            add_group(
                &mut groups,
                &mut seen,
                self.session_id.clone(),
                "main".to_string(),
                0,
            );
        }
        for agent in &self.agents {
            let reference = Self::agent_reference(agent);
            let Some(id) = reference.get("sessionId").and_then(Value::as_str) else {
                continue;
            };
            let name = reference
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            let depth = reference.get("depth").and_then(Value::as_u64).unwrap_or(1) as usize;
            add_group(
                &mut groups,
                &mut seen,
                id.to_string(),
                name.to_string(),
                depth,
            );
        }

        let mut assigned = HashSet::new();
        for group in &mut groups {
            for task in &self.background_tasks {
                if task.child_session_id == group.agent_id {
                    group.entries.push(DetailTaskRow::Agent(task.clone()));
                    assigned.insert(task.id.clone());
                }
            }
            for task in self.process_tasks_for(&group.agent_id) {
                group.entries.push(DetailTaskRow::Process(task));
            }
        }

        // Tasks whose owner agent has already left the tree still get a stable group.
        let mut orphan_agents: Vec<String> = Vec::new();
        for task in &self.background_tasks {
            if !assigned.contains(&task.id) && !seen.contains(&task.child_session_id) {
                orphan_agents.push(task.child_session_id.clone());
            }
        }
        for agent_id in self.agent_process_tasks.keys() {
            if !seen.contains(agent_id) {
                orphan_agents.push(agent_id.clone());
            }
        }
        for agent_id in orphan_agents.into_iter().collect::<HashSet<_>>() {
            let mut entries = Vec::new();
            for task in &self.background_tasks {
                if task.child_session_id == agent_id {
                    entries.push(DetailTaskRow::Agent(task.clone()));
                }
            }
            entries.extend(
                self.process_tasks_for(&agent_id)
                    .into_iter()
                    .map(DetailTaskRow::Process),
            );
            groups.push(TaskViewGroup {
                agent_id,
                name: "closed agent".to_string(),
                depth: 1,
                entries,
            });
        }

        for group in &mut groups {
            group.entries.retain(|row| row.status() == "running");
            group.entries.sort_by_key(|row| match row {
                DetailTaskRow::Agent(task) => task.started_at,
                DetailTaskRow::Process(task) => task.started_at,
            });
        }
        groups.retain(|group| !group.entries.is_empty());
        groups
    }

    pub fn task_view_entries(&self) -> Vec<TaskViewEntry> {
        self.task_view_groups()
            .into_iter()
            .flat_map(|group| {
                group.entries.into_iter().map(move |row| TaskViewEntry {
                    agent_id: group.agent_id.clone(),
                    row,
                })
            })
            .collect()
    }

    pub fn open_task_view(&mut self, anchor_agent: Option<String>) {
        self.task_view_open = true;
        self.task_view_anchor = anchor_agent;
        self.task_view_scroll = 0;
        let agent_ids = self
            .agents
            .iter()
            .filter_map(|agent| {
                Self::agent_reference(agent)
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect::<Vec<_>>();
        for agent_id in agent_ids {
            self.request_process_tasks(&agent_id);
        }
        let session_id = self.session_id.clone();
        self.request_process_tasks(&session_id);
        let entries = self.task_view_entries();
        if let Some(agent_id) = self.task_view_anchor.clone() {
            let first = entries.iter().position(|entry| entry.agent_id == agent_id);
            self.task_view_selection = first.unwrap_or(0);
        } else {
            self.task_view_selection = self
                .task_view_selection
                .min(entries.len().saturating_sub(1));
        }
    }

    pub fn close_task_view(&mut self) {
        self.task_view_open = false;
        self.task_view_close_rect = None;
    }

    pub fn move_task_view_selection(&mut self, delta: isize) {
        let count = self.task_view_entries().len();
        if count == 0 {
            self.task_view_selection = 0;
            return;
        }
        let next = self.task_view_selection as isize + delta;
        self.task_view_selection = next.clamp(0, count as isize - 1) as usize;
    }

    pub fn selected_task_view_entry(&self) -> Option<TaskViewEntry> {
        self.task_view_entries()
            .get(self.task_view_selection)
            .cloned()
    }

    pub fn kill_selected_task_view_entry(&mut self) {
        let Some(entry) = self.selected_task_view_entry() else {
            return;
        };
        match entry.row {
            DetailTaskRow::Process(task) => {
                self.send_rpc(
                    "processTask.kill",
                    json!({
                        "sessionId": self.session_id,
                        "agentId": entry.agent_id,
                        "id": task.id,
                    }),
                );
            }
            DetailTaskRow::Agent(task) => {
                self.send_rpc(
                    "backgroundTask.kill",
                    json!({
                        "sessionId": self.session_id,
                        "id": task.id,
                    }),
                );
            }
        }
    }

    pub fn request_process_tasks(&mut self, agent_id: &str) {
        if self.session_id.is_empty() {
            return;
        }
        let id = self.send_rpc(
            "processTask.list",
            json!({ "sessionId": self.session_id, "agentId": agent_id }),
        );
        self.pending_process_tasks.insert(id, agent_id.to_string());
    }

    pub fn open_selected_task_view_entry(&mut self) {
        let Some(entry) = self.selected_task_view_entry() else {
            return;
        };
        match entry.row {
            DetailTaskRow::Agent(task) => {
                self.open_agent_history(task.child_session_id.clone(), task.name.clone());
            }
            DetailTaskRow::Process(task) => {
                self.open_process_output(task, &entry.agent_id);
            }
        }
    }

    pub fn kill_selected_detail_task(&mut self, agent_id: &str) {
        let Some(row) = self
            .detail_rows(agent_id)
            .get(self.agent_detail_task)
            .cloned()
        else {
            return;
        };
        match row {
            DetailTaskRow::Process(task) => {
                self.send_rpc(
                    "processTask.kill",
                    json!({ "sessionId": self.session_id, "agentId": agent_id, "id": task.id }),
                );
            }
            DetailTaskRow::Agent(task) => {
                self.send_rpc(
                    "backgroundTask.kill",
                    json!({ "sessionId": self.session_id, "id": task.id }),
                );
            }
        }
    }

    pub fn leave_agent_tasks(&mut self) {
        self.agent_detail_focus = false;
    }

    pub fn move_detail_task(&mut self, delta: isize, agent_id: &str) {
        let count = self.detail_rows(agent_id).len();
        if count == 0 {
            self.agent_detail_task = 0;
            return;
        }
        let next = self.agent_detail_task as isize + delta;
        self.agent_detail_task = next.clamp(0, count as isize - 1) as usize;
    }

    pub fn open_selected_detail_task(&mut self, agent_id: &str) {
        let Some(row) = self
            .detail_rows(agent_id)
            .get(self.agent_detail_task)
            .cloned()
        else {
            return;
        };
        match row {
            DetailTaskRow::Agent(task) => {
                self.open_agent_history(task.child_session_id.clone(), task.name.clone());
            }
            DetailTaskRow::Process(task) => {
                self.open_process_output(task, agent_id);
            }
        }
    }

    fn open_process_output(&mut self, task: ProcessTask, owner_id: &str) {
        let request_id = self.send_rpc(
            "processTask.output",
            json!({ "sessionId": self.session_id, "agentId": owner_id, "id": task.id }),
        );
        self.pending_process_output.insert(
            request_id,
            PendingAgentHistory {
                id: task.id.clone(),
                name: task.command.clone(),
                log_path: task.log_path.clone(),
            },
        );
        self.agent_history = Some(AgentHistoryView {
            id: task.id,
            name: task.command,
            rows: vec![Row {
                text: "Loading process output…".to_string(),
                tone: Tone::Dim,
                kind: RowKind::Plain,
                block_id: None,
                duration_ms: None,
            }],
            scroll: 0,
            error: None,
            running_tools: HashSet::new(),
            nested_tools: HashSet::new(),
            pending_notifications: Vec::new(),
            thinking_steps: ThinkingSteps::default(),
        });
        self.agent_picker_open = false;
        self.agent_detail_focus = false;
    }

    pub fn selected_panel_agent_id(&self) -> String {
        if self.agent_picker_index == 0 {
            return self.session_id.clone();
        }
        self.panel_agents()
            .get(self.agent_picker_index.saturating_sub(1))
            .map(|agent| Self::agent_id(agent).to_string())
            .unwrap_or_else(|| self.session_id.clone())
    }

    fn upsert_agent(&mut self, agent: Value, change: &str) {
        let id = Self::agent_id(&agent).to_string();
        if change == "closed" {
            self.remove_agent_tree(&id);
            return;
        }
        if let Some(existing) = self
            .agents
            .iter_mut()
            .find(|item| Self::agent_id(item) == id)
        {
            if existing.get("progress").is_none() {
                if let Some(object) = existing.as_object_mut() {
                    object.insert("progress".to_string(), json!({ "running": true }));
                }
            }
            if let Some(object) = existing.as_object_mut() {
                object.insert("state".to_string(), Value::String("running".to_string()));
            }
            if let Some(reference) = existing.get_mut("subagent") {
                *reference = agent;
            }
        } else {
            self.agents.push(json!({
                "subagent": agent,
                "state": "running",
                "progress": { "running": true, "startedAt": now_unix_ms() },
            }));
        }
        self.clamp_agent_selection();
    }

    fn remove_agent_tree(&mut self, id: &str) {
        let mut removed = HashSet::new();
        let mut pending = vec![id.to_string()];
        while let Some(current) = pending.pop() {
            if !removed.insert(current.clone()) {
                continue;
            }
            for agent in &self.agents {
                let reference = Self::agent_reference(agent);
                let parent = reference
                    .get("parentId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let child = Self::agent_id(agent).to_string();
                if parent == current && !removed.contains(&child) {
                    pending.push(child);
                }
            }
        }
        if self
            .agent_history
            .as_ref()
            .is_some_and(|view| removed.contains(&view.id))
        {
            self.agent_history = None;
        }
        self.agents
            .retain(|agent| !removed.contains(Self::agent_id(agent)));
        self.clamp_agent_selection();
    }

    fn clamp_agent_selection(&mut self) {
        if self.agents.is_empty() {
            self.agent_picker_open = false;
            self.agent_detail_focus = false;
        }
        let count = self.panel_count();
        self.agent_picker_index = self.agent_picker_index.min(count);
        let max_offset = count.saturating_sub(AGENT_PANEL_WINDOW);
        self.agent_panel_offset = self.agent_panel_offset.min(max_offset);
    }

    fn apply_agent_event(&mut self, reference: Value, event: &Value) {
        let id = Self::agent_id(&reference).to_string();
        if id.is_empty() {
            return;
        }
        let agent_name = Self::agent_reference(&reference)
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("agent")
            .to_string();
        if !self.agents.iter().any(|agent| Self::agent_id(agent) == id) {
            self.agents.push(json!({
                "subagent": reference,
                "state": "running",
                "progress": { "running": true, "startedAt": now_unix_ms() },
            }));
        }

        let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
        if let Some(agent) = self
            .agents
            .iter_mut()
            .find(|agent| Self::agent_id(agent) == id)
        {
            if let Some(object) = agent.as_object_mut() {
                object.insert("state".to_string(), json!("running"));
            }
            if agent.get("progress").is_none() {
                if let Some(object) = agent.as_object_mut() {
                    object.insert("progress".to_string(), json!({}));
                }
            }
            if let Some(progress) = agent
                .get_mut("progress")
                .and_then(|value| value.as_object_mut())
            {
                if !progress.contains_key("startedAt") {
                    progress.insert("startedAt".to_string(), json!(now_unix_ms()));
                }
                match event_type {
                    "turn/started" => {
                        progress.insert("running".to_string(), json!(true));
                        progress.insert("steps".to_string(), json!(0));
                        progress.insert("toolCalls".to_string(), json!(0));
                        progress.insert("activeTool".to_string(), Value::Null);
                        progress.insert("lastText".to_string(), Value::String(String::new()));
                        progress.remove("outcome");
                    }
                    "step/started" => {
                        let steps = progress.get("steps").and_then(Value::as_u64).unwrap_or(0);
                        progress.insert("steps".to_string(), json!(steps + 1));
                    }
                    "input/accepted"
                        if event.get("source").and_then(Value::as_str) == Some("parent") =>
                    {
                        let text = event.get("text").and_then(Value::as_str).unwrap_or("");
                        let tasks = progress.get("tasks").and_then(Value::as_u64).unwrap_or(0);
                        progress.insert("tasks".to_string(), json!(tasks + 1));
                        progress.insert(
                            "task".to_string(),
                            json!(preview(&Value::String(text.to_string()), 240)),
                        );
                    }
                    "approval/requested" => {
                        let pending = progress
                            .get("pendingApprovals")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        progress.insert("pendingApprovals".to_string(), json!(pending + 1));
                    }
                    "approval/resolved" => {
                        let pending = progress
                            .get("pendingApprovals")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        progress.insert(
                            "pendingApprovals".to_string(),
                            json!(pending.saturating_sub(1)),
                        );
                    }
                    "tool/requested" => {
                        progress.insert("running".to_string(), json!(true));
                        let name = event.get("name").and_then(Value::as_str).unwrap_or("tool");
                        let args = event.get("args").cloned().unwrap_or(Value::Null);
                        progress.insert(
                            "activeTool".to_string(),
                            json!({ "name": name, "args": args }),
                        );
                        progress
                            .entry("toolCalls")
                            .and_modify(|value| *value = json!(value.as_u64().unwrap_or(0) + 1))
                            .or_insert(json!(1));
                    }
                    "tool/result" => {
                        progress.insert("activeTool".to_string(), Value::Null);
                    }
                    "model/message"
                        if event.get("partial").and_then(Value::as_bool) != Some(true) =>
                    {
                        if let Some(text) = event
                            .pointer("/message/text")
                            .and_then(Value::as_str)
                            .filter(|text| !text.trim().is_empty())
                        {
                            progress.insert(
                                "lastText".to_string(),
                                json!(preview(&Value::String(text.to_string()), 180)),
                            );
                        }
                    }
                    "model/usage" => {
                        let input = event
                            .pointer("/usage/input")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let output = event
                            .pointer("/usage/output")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let tokens = progress.get("tokens").and_then(Value::as_u64).unwrap_or(0);
                        progress.insert("tokens".to_string(), json!(tokens + input + output));
                    }
                    "turn/completed" => {
                        let outcome = event
                            .pointer("/outcome/status")
                            .and_then(Value::as_str)
                            .unwrap_or("completed");
                        progress.insert("activeTool".to_string(), Value::Null);
                        progress.insert("pendingApprovals".to_string(), json!(0));
                        progress.insert("running".to_string(), json!(false));
                        progress.insert("outcome".to_string(), json!(outcome));
                        progress.insert("endedAt".to_string(), json!(now_unix_ms()));
                        if let Some(object) = agent.as_object_mut() {
                            object.insert("state".to_string(), json!("idle"));
                        }
                    }
                    _ => {}
                }
            }
        }

        match event_type {
            "approval/requested" => {
                let request_id = event
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let name = event.get("name").and_then(Value::as_str).unwrap_or("tool");
                self.enqueue_approval(Approval {
                    request_id,
                    title: format!(
                        "[{agent_name}] {name} {}",
                        preview(event.get("args").unwrap_or(&Value::Null), 120)
                    ),
                    session_id: Some(id.clone()),
                    guard_reason: guard_reason_from(event),
                });
            }
            "approval/resolved" => {
                let request_id = event
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                self.resolve_approval(request_id);
            }
            "user-input/requested" => {
                if let Some(state) = UserInputState::from_json(event, Some(id.clone())) {
                    self.enqueue_user_input(state);
                }
            }
            "user-input/resolved" => {
                let request_id = event
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                self.resolve_user_input(request_id);
            }
            _ => {}
        }

        if let Some(view) = self.agent_history.as_mut() {
            if view.id == id {
                let at_bottom = view.scroll == 0;
                append_agent_event_row(view, event);
                if view.rows.len() > MAX_ROWS {
                    let extra = view.rows.len() - MAX_ROWS;
                    view.rows.drain(..extra);
                }
                if at_bottom {
                    view.scroll = 0;
                }
            }
        }
        self.clamp_agent_selection();
    }

    fn note_plan_request(&mut self, call_id: &str, name: &str, args: Option<&Value>) {
        if name != "update_plan" {
            return;
        }
        self.latest_plan_call_id = Some(call_id.to_string());
        if let Some(steps) = args.and_then(parse_plan_steps) {
            self.plan_steps = steps;
        }
    }

    fn note_plan_result(&mut self, call_id: &str, name: &str, output: Option<&Value>) {
        if name != "update_plan" || self.latest_plan_call_id.as_deref() != Some(call_id) {
            return;
        }
        if let Some(steps) = output.and_then(parse_plan_steps) {
            self.plan_steps = steps;
        }
    }

    pub fn copy_text_at(&mut self, column: u16, row: u16) -> Option<String> {
        let region = self
            .copy_regions
            .iter()
            .find(|region| {
                row == region.y
                    && column >= region.x
                    && column < region.x.saturating_add(region.width)
            })
            .cloned();
        if let Some(region) = region {
            self.copy_feedback = Some(CopyFeedback {
                source_id: region.source_id,
                expires_at: Instant::now() + Duration::from_secs(2),
            });
            self.transcript_selection_anchor = None;
            self.transcript_selection_head = None;
            return Some(region.text);
        }
        None
    }

    /// Returns the URL of a hyperlink whose screen rectangle contains `(column, row)`.
    pub fn link_at(&self, column: u16, row: u16) -> Option<&str> {
        self.link_regions
            .iter()
            .find(|region| {
                row == region.y
                    && column >= region.x
                    && column < region.x.saturating_add(region.width)
            })
            .map(|region| region.url.as_str())
    }

    /// Whether a model-provided URL is safe to hand to the system opener.
    /// Only web and mail schemes are allowed; blocks `javascript:`, `file:`, etc.
    pub fn is_openable_url(url: &str) -> bool {
        let url = url.trim();
        url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:")
    }

    pub fn expire_copy_feedback(&mut self, now: Instant) -> bool {
        let expired = self
            .copy_feedback
            .is_some_and(|feedback| feedback.expires_at <= now);
        if expired {
            self.copy_feedback = None;
        }
        expired
    }

    pub fn toggle_block_at_row(&mut self, row: u16) -> bool {
        let Some(region) = self
            .block_regions
            .iter()
            .find(|region| row >= region.y && row < region.y.saturating_add(region.height))
            .cloned()
        else {
            return false;
        };
        if self.expanded_blocks.remove(&region.id) {
            return true;
        }
        self.expanded_blocks.insert(region.id.clone());
        if let Some(call_id) = region
            .id
            .strip_suffix(":params")
            .or_else(|| region.id.strip_suffix(":result"))
        {
            self.request_tool_details(call_id);
        }
        true
    }

    pub fn request_tool_details(&mut self, call_id: &str) {
        if call_id.is_empty()
            || self.tool_details_loaded.contains(call_id)
            || self
                .pending_tool_details
                .values()
                .any(|pending_id| pending_id == call_id)
        {
            return;
        }
        let id = self.send_rpc(
            "session.tool",
            json!({ "sessionId": self.session_id, "callId": call_id }),
        );
        self.pending_tool_details.insert(id, call_id.to_string());
    }

    fn apply_tool_details(&mut self, call_id: &str, result: &Value) {
        let requested = result.get("requested").cloned().unwrap_or(Value::Null);
        let tool_result = result.get("result").cloned();
        let name = requested
            .get("name")
            .and_then(Value::as_str)
            .or_else(|| self.call_names.get(call_id).map(String::as_str))
            .unwrap_or("tool")
            .to_string();
        self.call_names.insert(call_id.to_string(), name.clone());

        let args = requested.get("args").unwrap_or(&Value::Null);
        if self.latest_plan_call_id.as_deref() == Some(call_id) {
            if let Some(steps) = parse_plan_steps(args) {
                self.plan_steps = steps;
            }
            if let Some(result_event) = tool_result.as_ref() {
                let result = result_event.get("result").unwrap_or(&Value::Null);
                let status = result.get("status").and_then(Value::as_str);
                if status == Some("ok") {
                    if let Some(steps) = result.get("output").and_then(parse_plan_steps) {
                        self.plan_steps = steps;
                    }
                }
            }
        }
        let mut text = format!("⏺ {name} {}", preview(args, 4_000));
        if let Some(result_event) = tool_result {
            let result = result_event.get("result").cloned().unwrap_or(Value::Null);
            let status = result
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let summary = if status == "ok" {
                format!(
                    "⎿ ok {}",
                    preview(result.get("output").unwrap_or(&Value::Null), 20_000)
                )
            } else {
                format!(
                    "⎿ {} {}",
                    result
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("error"),
                    result.get("message").and_then(Value::as_str).unwrap_or("")
                )
            };
            text.push('\n');
            text.push_str(&summary);
            self.running_tools.remove(call_id);
        }

        if let Some(row) = self
            .rows
            .iter_mut()
            .find(|row| row.kind == RowKind::Tool && row.block_id.as_deref() == Some(call_id))
        {
            row.text = text;
        }
        self.tool_details_loaded.insert(call_id.to_string());
    }

    pub fn composer_mouse_down(&mut self, column: u16, row: u16) -> bool {
        let now = Instant::now();
        let repeated = self
            .last_click_at
            .is_some_and(|at| now.duration_since(at).as_millis() <= 500)
            && self.last_click_position == (column, row);
        self.click_count = if repeated {
            (self.click_count % 3) + 1
        } else {
            1
        };
        self.last_click_at = Some(now);
        self.last_click_position = (column, row);

        match self.click_count {
            3 => {
                self.select_all();
                true
            }
            2 => self.select_word_at(column, row),
            _ => self.begin_composer_selection(column, row),
        }
    }

    pub fn begin_composer_selection(&mut self, column: u16, row: u16) -> bool {
        let Some(position) = self.composer_char_at(column, row) else {
            return false;
        };
        self.cursor = position;
        self.selection_anchor = Some(position);
        true
    }

    fn select_word_at(&mut self, column: u16, row: u16) -> bool {
        let Some(position) = self.composer_char_at(column, row) else {
            return false;
        };
        let chars = self.input.chars().collect::<Vec<_>>();
        if chars.is_empty() {
            return false;
        }
        let position = position.min(chars.len().saturating_sub(1));
        let wordish = |ch: char| ch.is_alphanumeric() || ch == '_';
        let mut start = position;
        let mut end = position + 1;

        if wordish(chars[position]) {
            while start > 0 && wordish(chars[start - 1]) {
                start -= 1;
            }
            while end < chars.len() && wordish(chars[end]) {
                end += 1;
            }
        } else if !chars[position].is_whitespace() {
            while start > 0 && !chars[start - 1].is_whitespace() && !wordish(chars[start - 1]) {
                start -= 1;
            }
            while end < chars.len() && !chars[end].is_whitespace() && !wordish(chars[end]) {
                end += 1;
            }
        }

        self.selection_anchor = Some(start);
        self.cursor = end;
        true
    }

    pub fn extend_composer_selection(&mut self, column: u16, row: u16) {
        if self.selection_anchor.is_none() {
            self.selection_anchor = Some(self.cursor);
        }
        if let Some(position) = self.composer_char_at(column, row) {
            self.cursor = position;
        }
    }

    pub fn clear_selection(&mut self) {
        self.selection_anchor = None;
    }

    pub fn begin_keyboard_selection(&mut self) {
        if self.selection_anchor.is_none() {
            self.selection_anchor = Some(self.cursor);
        }
    }

    pub fn select_all(&mut self) {
        self.selection_anchor = Some(0);
        self.cursor = self.input.chars().count();
    }

    pub fn selected_text(&self) -> Option<String> {
        let (start, end) = self.selection_range()?;
        Some(self.input.chars().skip(start).take(end - start).collect())
    }

    fn selection_range(&self) -> Option<(usize, usize)> {
        let anchor = self.selection_anchor?;
        let (start, end) = if anchor <= self.cursor {
            (anchor, self.cursor)
        } else {
            (self.cursor, anchor)
        };
        (start != end).then_some((start, end))
    }

    fn delete_selected_range(&mut self) -> bool {
        let Some((start, end)) = self.selection_range() else {
            self.selection_anchor = None;
            return false;
        };
        let start_byte = self.byte_offset_for_char(start);
        let end_byte = self.byte_offset_for_char(end);
        self.input.drain(start_byte..end_byte);
        self.cursor = start;
        self.selection_anchor = None;
        true
    }

    fn byte_offset_for_char(&self, char_index: usize) -> usize {
        self.input
            .char_indices()
            .nth(char_index)
            .map(|(offset, _)| offset)
            .unwrap_or(self.input.len())
    }

    fn composer_char_at(&self, column: u16, row: u16) -> Option<usize> {
        if self.composer_line_bounds.is_empty() || row < self.composer_y {
            return None;
        }
        let visual_row = usize::from(row - self.composer_y) + self.composer_scroll;
        let (start, end) = self
            .composer_line_bounds
            .get(visual_row)
            .copied()
            .unwrap_or_else(|| *self.composer_line_bounds.last().unwrap_or(&(0, 0)));

        // The rendered paragraph starts with the two-column `❯ `/`  ` prefix.
        let display_column = usize::from(column.saturating_sub(self.composer_x)).saturating_sub(2);
        let mut offset = 0usize;
        let mut width = 0usize;
        for (index, ch) in self.input.chars().skip(start).take(end - start).enumerate() {
            let char_width = ch.width().unwrap_or(0);
            // Place the caret after a wide CJK glyph when clicking its right half;
            // otherwise clicking 你/好 can leave the caret before the glyph so
            // Backspace appears to do nothing.
            let after_threshold = width + char_width.saturating_add(1) / 2;
            if display_column >= after_threshold {
                width += char_width;
                offset = index + 1;
            } else {
                break;
            }
        }
        Some(start + offset)
    }

    fn visual_column(&self, line_index: usize) -> usize {
        let Some((start, end)) = self.composer_line_bounds.get(line_index).copied() else {
            return 0;
        };
        let cursor_offset = self.cursor.clamp(start, end).saturating_sub(start);
        self.input
            .chars()
            .skip(start)
            .take(cursor_offset)
            .map(|ch| ch.width().unwrap_or(0))
            .sum()
    }

    pub fn set_server_capabilities(&mut self, init: &Value) {
        // Accept either the initialize result object ({ capabilities: [...] })
        // or a bare capabilities array.
        let capabilities = init.get("capabilities").unwrap_or(init);
        if let Some(items) = capabilities.as_array() {
            self.steer_capable = items.iter().any(|item| {
                item.as_str() == Some("turn.steer") || item.as_str() == Some("session.steer")
            });
        }
    }

    pub fn steer_pending_count(&self) -> usize {
        self.pending_inputs
            .iter()
            .filter(|item| item.kind == PendingKind::Steer)
            .count()
    }

    pub fn queue_pending_count(&self) -> usize {
        self.pending_inputs
            .iter()
            .filter(|item| item.kind == PendingKind::Queue)
            .count()
    }

    /// Enter: steer into the active turn when the daemon supports it and a turn
    /// is running; otherwise a normal (next-turn) submit.
    pub fn submit_input(&mut self) {
        self.submit_turn(false);
    }

    /// Tab: explicitly queue the message for the next turn.
    pub fn submit_queued(&mut self) {
        self.submit_turn(true);
    }

    fn submit_turn(&mut self, force_queue: bool) {
        let text = self.input.trim().to_string();
        let has_attachments = !self.pending_attachments.is_empty();
        // Image-only submissions are valid when attachments are staged.
        if (text.is_empty() && !has_attachments)
            || self.session_id.is_empty()
            || self.connection_status.is_some()
        {
            return;
        }
        // While viewing a subagent/collaborator transcript, address that agent
        // directly instead of the root session.
        if let Some(view) = self.agent_history.as_ref() {
            // `agent.send` has no attachment field; never silently drop images.
            if has_attachments {
                self.push_line(
                    "attachments can only be sent to the main session · run /image clear to remove them",
                    Tone::Warn,
                );
                return;
            }
            let agent_id = view.id.clone();
            let draft = self.input.clone();
            let id = self.send_rpc(
                "agent.send",
                json!({"sessionId": self.session_id, "agentId": agent_id, "text": text}),
            );
            self.pending_agent_sends.insert(id, draft);
        } else {
            // Legacy `turn.steer` does not accept attachment refs; image turns
            // always go through `turn.submit`, which validates empty text with
            // attachments and supports delivery/queue semantics.
            let steer = !force_queue && self.running && self.steer_capable && !has_attachments;
            let draft = self.input.clone();
            let attachment_ids: Vec<String> = self
                .pending_attachments
                .iter()
                .map(|a| a.id.clone())
                .collect();
            if steer {
                // Stable per-send id; the daemon dedupes durable retries.
                let client_message_id = format!("tui-{}-{}", std::process::id(), self.next_rpc_id);
                let id = self.send_rpc(
                    "turn.steer",
                    json!({
                        "sessionId": self.session_id,
                        "text": text,
                        "clientMessageId": client_message_id,
                    }),
                );
                self.pending_turn_sends.insert(
                    id,
                    PendingTurnSend {
                        draft,
                        attachment_ids: Vec::new(),
                    },
                );
            } else {
                let params =
                    attachments::submit_params(&self.session_id, &text, &self.pending_attachments);
                let id = self.send_rpc("turn.submit", params);
                self.pending_turn_sends.insert(
                    id,
                    PendingTurnSend {
                        draft,
                        attachment_ids,
                    },
                );
            }
        }
        self.input.clear();
        self.cursor = 0;
        self.confirmed_command = None;
        self.selection_anchor = None;
        self.backlog = 0;
    }

    pub fn interrupt(&mut self) {
        if self.session_id.is_empty() {
            return;
        }
        self.send_rpc("turn.interrupt", json!({"sessionId": self.session_id}));
    }

    pub fn current_approval(&self) -> Option<&Approval> {
        self.approvals.front()
    }

    pub fn enqueue_approval(&mut self, approval: Approval) {
        if self
            .approvals
            .iter()
            .any(|existing| existing.request_id == approval.request_id)
        {
            return;
        }
        let was_empty = self.approvals.is_empty();
        self.approvals.push_back(approval);
        if was_empty {
            self.approval_selected = 0;
        }
    }

    pub fn resolve_approval(&mut self, request_id: &str) {
        let position = self
            .approvals
            .iter()
            .position(|approval| approval.request_id == request_id);
        let Some(position) = position else { return };
        self.approvals.remove(position);
        if position == 0 {
            self.approval_selected = 0;
        }
    }

    pub fn move_approval_selection(&mut self, delta: i32) {
        let count = APPROVAL_CHOICES.len();
        self.approval_selected = if delta < 0 {
            (self.approval_selected + count - 1) % count
        } else {
            (self.approval_selected + 1) % count
        };
    }

    pub fn choose_approval_digit(&mut self, digit: usize) -> bool {
        if (1..=APPROVAL_CHOICES.len()).contains(&digit) {
            self.approval_selected = digit - 1;
            true
        } else {
            false
        }
    }

    pub fn confirm_approval_selection(&mut self) {
        let (decision, scope, _) = APPROVAL_CHOICES[self.approval_selected.min(2)];
        self.respond_approval(decision, scope);
    }

    pub fn respond_approval(&mut self, decision: &str, scope: &str) {
        let Some(approval) = self.approvals.pop_front() else {
            return;
        };
        self.approval_selected = 0;
        let session_id = approval
            .session_id
            .clone()
            .unwrap_or_else(|| self.session_id.clone());
        self.send_rpc(
            "approval.respond",
            json!({
                "sessionId": session_id,
                "requestId": approval.request_id,
                "decision": decision,
                "scope": scope,
            }),
        );
    }

    pub fn enqueue_user_input(&mut self, state: UserInputState) {
        let duplicate = self
            .user_input
            .as_ref()
            .is_some_and(|current| current.request_id == state.request_id)
            || self
                .waiting_user_inputs
                .iter()
                .any(|waiting| waiting.request_id == state.request_id);
        if duplicate {
            return;
        }
        if self.user_input.is_none() {
            self.user_input = Some(state);
        } else {
            self.waiting_user_inputs.push_back(state);
        }
    }

    pub fn resolve_user_input(&mut self, request_id: &str) {
        if self
            .user_input
            .as_ref()
            .is_some_and(|current| current.request_id == request_id)
        {
            self.user_input = self.waiting_user_inputs.pop_front();
            return;
        }
        self.waiting_user_inputs
            .retain(|state| state.request_id != request_id);
    }

    fn advance_user_input_after_answer(&mut self) {
        if self.user_input.is_some() {
            return;
        }
        self.user_input = self.waiting_user_inputs.pop_front();
    }

    /// Esc first leaves the free-text composer; a second Esc cancels the request.
    pub fn user_input_escape(&mut self) {
        let cancel = self.user_input.as_mut().is_some_and(|state| {
            if state.composing {
                state.composing = false;
                false
            } else {
                true
            }
        });
        if cancel {
            self.cancel_user_input();
        }
    }

    pub fn confirm_user_input(&mut self) {
        let Some(state) = self.user_input.take() else {
            return;
        };
        let session_id = state
            .session_id
            .clone()
            .unwrap_or_else(|| self.session_id.clone());
        let supplement = state.supplement_index() == Some(state.selected);
        let decision = if state.composing || supplement {
            let text = state.draft.trim().to_string();
            if text.is_empty() {
                self.user_input = Some(state);
                return;
            }
            json!({
                "outcome": "answered",
                "answer": { "text": text, "selectedIndex": Value::Null, "custom": true }
            })
        } else {
            let Some(option) = state.options.get(state.selected) else {
                self.user_input = Some(state);
                return;
            };
            json!({
                "outcome": "answered",
                "answer": {
                    "text": option.label,
                    "selectedIndex": state.selected,
                    "custom": false,
                }
            })
        };
        self.send_rpc(
            "userInput.respond",
            json!({
                "sessionId": session_id,
                "requestId": state.request_id,
                "decision": decision,
            }),
        );
        self.advance_user_input_after_answer();
    }

    pub fn cancel_user_input(&mut self) {
        let Some(state) = self.user_input.take() else {
            return;
        };
        let session_id = state
            .session_id
            .clone()
            .unwrap_or_else(|| self.session_id.clone());
        self.send_rpc(
            "userInput.respond",
            json!({
                "sessionId": session_id,
                "requestId": state.request_id,
                "decision": { "outcome": "cancelled", "reason": "user" },
            }),
        );
        self.advance_user_input_after_answer();
    }

    /// Startup pixel animation timeline. The TypeScript intro played 12 frames once; the Rust
    /// client holds it a little longer in a centered card so the full animation is noticeable.
    pub fn intro_frame(&self) -> Option<usize> {
        let elapsed_ms = self.started_at.elapsed().as_millis();
        if elapsed_ms >= 1_800 {
            None
        } else {
            Some((elapsed_ms / 75) as usize)
        }
    }

    /// Current looping frame index for an installed custom avatar.
    pub fn avatar_frame_index(&self) -> Option<usize> {
        let asset = self.avatar.as_ref()?;
        let elapsed_ms = self.started_at.elapsed().as_millis();
        Some(asset.frame_index_at(elapsed_ms))
    }

    /// True when a custom avatar is visible and its frame advanced since the
    /// last paint. The tick loop uses this to redraw only on frame boundaries
    /// instead of redrawing continuously while idle (which would perturb IME).
    pub fn avatar_frame_changed(&self) -> bool {
        // The Kitty HD overlay is a static image; the half-block timeline is
        // not painted in that mode, so don't schedule frame redraws for it.
        if self.avatar_kitty.is_some() || self.avatar.is_none() || !self.avatar_visible {
            return false;
        }
        let Some(index) = self.avatar_frame_index() else {
            return false;
        };
        self.avatar_drawn_frame != Some(index)
    }

    /// Returns true when Ctrl-C should exit because it is the second idle press.
    pub fn ctrl_c(&mut self) -> bool {
        let now = Instant::now();
        if self.running {
            self.interrupt();
            self.last_ctrl_c = None;
            return false;
        }
        if let Some(previous) = self.last_ctrl_c {
            if now.duration_since(previous).as_millis() < 1500 {
                return true;
            }
        }
        self.last_ctrl_c = Some(now);
        false
    }

    fn byte_cursor(&self) -> usize {
        self.input
            .char_indices()
            .nth(self.cursor)
            .map(|(index, _)| index)
            .unwrap_or(self.input.len())
    }

    fn send_rpc(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next_rpc_id;
        self.next_rpc_id += 1;
        let frame = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .unwrap_or_default();
        let _ = self.writer.write_all(format!("{frame}\n").as_bytes());
        let _ = self.writer.flush();
        id
    }

    pub fn open_agent_picker(&mut self) {
        if !self.has_agent_panel() {
            return;
        }
        if self.panel_count() == 0 && !self.agents.is_empty() {
            self.agent_panel_tab = "subagents".to_string();
        }
        let count = self.panel_count();
        self.agent_picker_open = true;
        self.agent_detail_focus = false;
        self.agent_detail_task = 0;
        // From main, start on the first agent. From an agent view, start on main so
        // one Enter returns to the root transcript.
        self.agent_picker_index = if self.agent_history.is_some() {
            0
        } else {
            1.min(count)
        };
        self.agent_panel_offset = 0;
        self.follow_agent_selection();
    }

    pub fn close_agent_picker(&mut self) {
        self.agent_picker_open = false;
    }

    pub fn switch_agent_tab(&mut self, direction: isize) {
        self.agent_panel_tab = if direction > 0 {
            if self.agent_panel_tab == "subagents" {
                "agents".to_string()
            } else {
                "subagents".to_string()
            }
        } else if self.agent_panel_tab == "agents" {
            "subagents".to_string()
        } else {
            "agents".to_string()
        };
        self.agent_detail_focus = false;
        self.agent_detail_task = 0;
        let count = self.panel_count();
        self.agent_picker_index = self.agent_picker_index.min(count);
        self.agent_panel_offset = 0;
        self.follow_agent_selection();
    }

    pub fn move_agent_selection(&mut self, delta: isize) {
        let count = self.panel_count();
        let next = self.agent_picker_index as isize + delta;
        self.agent_picker_index = next.clamp(0, count as isize) as usize;
        self.agent_detail_task = 0;
        let agent_id = self.selected_panel_agent_id();
        self.request_process_tasks(&agent_id);
        self.follow_agent_selection();
    }

    fn follow_agent_selection(&mut self) {
        let agent_index = self.agent_picker_index.saturating_sub(1);
        let count = self.panel_count();
        if self.agent_picker_index == 0 {
            return;
        }
        if agent_index < self.agent_panel_offset {
            self.agent_panel_offset = agent_index;
        } else if agent_index >= self.agent_panel_offset + AGENT_PANEL_WINDOW {
            self.agent_panel_offset = agent_index - AGENT_PANEL_WINDOW + 1;
        }
        let max_offset = count.saturating_sub(AGENT_PANEL_WINDOW);
        self.agent_panel_offset = self.agent_panel_offset.min(max_offset);
    }

    pub fn open_selected_agent(&mut self) {
        if self.agent_picker_index == 0 {
            self.agent_history = None;
            self.agent_picker_open = false;
            return;
        }
        let row_index = self.agent_picker_index.saturating_sub(1);
        if self.agent_panel_tab == "tasks" {
            let Some(task) = self.background_tasks.get(row_index).cloned() else {
                return;
            };
            self.open_agent_history(task.child_session_id.clone(), task.name.clone());
            return;
        }
        let Some(agent) = self.panel_agents().get(row_index).copied().cloned() else {
            return;
        };
        let reference = Self::agent_reference(&agent);
        let Some(agent_id) = reference.get("sessionId").and_then(Value::as_str) else {
            return;
        };
        let name = reference
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("agent")
            .to_string();
        self.open_agent_history(agent_id.to_string(), name);
    }

    /// Opens the agent output view for a child session and requests its history.
    fn open_agent_history(&mut self, agent_id: String, name: String) {
        let request_id = self.send_rpc(
            "agent.history",
            json!({ "sessionId": self.session_id, "agentId": agent_id }),
        );
        self.pending_agent_history.insert(
            request_id,
            PendingAgentHistory {
                id: agent_id.clone(),
                name: name.clone(),
                log_path: None,
            },
        );
        self.agent_history = Some(AgentHistoryView {
            id: agent_id,
            name,
            rows: vec![Row {
                text: "Loading agent output…".to_string(),
                tone: Tone::Dim,
                kind: RowKind::Plain,
                block_id: None,
                duration_ms: None,
            }],
            scroll: 0,
            error: None,
            running_tools: HashSet::new(),
            nested_tools: HashSet::new(),
            pending_notifications: Vec::new(),
            thinking_steps: ThinkingSteps::default(),
        });
        self.agent_picker_open = false;
    }

    pub fn close_agent_view(&mut self) {
        self.agent_history = None;
    }

    pub fn scroll_agent_history(&mut self, delta: isize) {
        if let Some(view) = self.agent_history.as_mut() {
            let next = view.scroll as isize + delta;
            view.scroll = next.max(0) as usize;
        }
    }

    pub fn run_command_line(&mut self, line: &str) {
        // Claude Code-style entry acknowledgment for yolo mode, once per TUI session.
        if !self.allow_all_acknowledged && Self::is_allow_all_command(line) {
            self.allow_all_confirm = Some(line.trim().to_string());
            self.allow_all_confirm_selection = 0;
            return;
        }
        self.run_command(line, true);
    }

    pub fn move_allow_all_confirm_selection(&mut self, delta: i32) {
        let count = ALLOW_ALL_CHOICES.len();
        let current = self.allow_all_confirm_selection;
        self.allow_all_confirm_selection = if delta < 0 {
            (current + count - 1) % count
        } else {
            (current + 1) % count
        };
    }

    /// True for exactly the /approval allow-all command (whitespace tolerant).
    pub fn is_allow_all_command(line: &str) -> bool {
        let trimmed = line.trim().trim_start_matches('/');
        let mut parts = trimmed.split_whitespace();
        let name = parts.next().unwrap_or("");
        let mode = parts.next().unwrap_or("");
        let extra = parts.next();
        name.eq_ignore_ascii_case("approval")
            && mode.eq_ignore_ascii_case("allow-all")
            && extra.is_none()
    }

    pub fn confirm_allow_all(&mut self) {
        let sandboxed = self.allow_all_confirm_selection == 0;
        let line = self.allow_all_confirm.take();
        self.allow_all_acknowledged = true;
        if sandboxed {
            // Recommended Claude-style strategy: prompts off but keep the shell
            // OS sandbox and the file root boundary.
            for command in Self::allow_all_confirm_commands(true) {
                self.run_command(command, true);
            }
        } else if let Some(line) = line {
            self.run_command(&line, true);
        }
    }

    /// Command sequence for the chosen yolo flavor.
    pub fn allow_all_confirm_commands(sandboxed: bool) -> Vec<&'static str> {
        if sandboxed {
            vec![
                "/approval allow-all",
                "/approval sandbox on",
                "/approval fs workspace",
            ]
        } else {
            vec!["/approval allow-all"]
        }
    }

    pub fn cancel_allow_all_confirm(&mut self) {
        self.allow_all_confirm = None;
    }

    pub fn run_command_silent(&mut self, line: &str) {
        self.run_command(line, false);
    }

    fn run_command(&mut self, line: &str, echo: bool) -> Option<u64> {
        let line = line.trim();
        let line = line.strip_prefix('/').unwrap_or(line);
        let (name, args) = match line.split_once(char::is_whitespace) {
            Some((name, args)) => (name.trim(), args.trim()),
            None => (line.trim(), ""),
        };
        if name.is_empty() {
            return None;
        }
        if echo {
            self.push_line(
                format!("❯ /{name} {args}").trim_end().to_string(),
                Tone::User,
            );
        }
        // `/image` is a client-side command: it reads local files and calls
        // `attachment.put` before the refs can be submitted.
        if name == "image" {
            self.run_image_command(args);
            return None;
        }
        if name == "task-view" {
            self.open_task_view(None);
            return None;
        }
        if self.session_id.is_empty() {
            return None;
        }
        let id = self.send_rpc(
            "command.run",
            json!({"sessionId": self.session_id, "name": name, "args": args}),
        );
        self.pending_commands.insert(id);
        if echo {
            // Prompt-taking commands such as /workflow also append an input/accepted
            // event. The optimistic slash row is the one transcript entry we keep.
            self.command_input_waiters.push(id);
        }
        Some(id)
    }

    /// `/image <path> [paths...]` plus `clear`/`remove <n>` staging controls.
    fn run_image_command(&mut self, args: &str) {
        let trimmed = args.trim();
        if trimmed.is_empty() {
            self.push_line(
                "usage: /image <path> [path ...] · /image clear · /image remove <n>",
                Tone::Warn,
            );
            return;
        }
        let first = trimmed.split_whitespace().next().unwrap_or("");
        if first == "clear" {
            let removed = self.clear_image_attachments();
            self.push_line(
                format!("cleared {removed} pending image attachment(s)"),
                Tone::Dim,
            );
            return;
        }
        if first == "remove" {
            self.remove_image_arg(trimmed);
            return;
        }
        if self.session_id.is_empty() {
            self.push_line("image: no active session", Tone::Error);
            return;
        }
        let tokens = match attachments::tokenize_paths(trimmed) {
            Ok(tokens) => tokens,
            Err(error) => {
                self.push_line(format!("image: {error}"), Tone::Error);
                return;
            }
        };
        if tokens.is_empty() {
            self.push_line(
                "usage: /image <path> [path ...] · /image clear · /image remove <n>",
                Tone::Warn,
            );
            return;
        }
        for token in tokens {
            let staged = self.pending_attachments.len() + self.attachment_uploads.len();
            if staged >= attachments::MAX_PENDING_IMAGES {
                self.push_line(
                    format!(
                        "✗ {token}: at most {} images can be attached per message",
                        attachments::MAX_PENDING_IMAGES
                    ),
                    Tone::Error,
                );
                continue;
            }
            let prepared = match attachments::prepare_image(&token, &self.cwd) {
                Ok(prepared) => prepared,
                Err(error) => {
                    self.push_line(format!("✗ {error}"), Tone::Error);
                    continue;
                }
            };
            let data = crate::kitty_img::base64_encode(&prepared.bytes);
            let id = self.send_rpc(
                "attachment.put",
                attachments::put_params(
                    &self.session_id,
                    &data,
                    prepared.media_type,
                    &prepared.file_name,
                ),
            );
            self.attachment_uploads.insert(
                id,
                AttachmentUpload {
                    name: prepared.file_name,
                    size: prepared.bytes.len() as u64,
                },
            );
        }
    }

    fn remove_image_arg(&mut self, args: &str) {
        let index_text = args.strip_prefix("remove").unwrap_or("").trim();
        let index: usize = match index_text.parse() {
            Ok(index) => index,
            Err(_) => {
                self.push_line("usage: /image remove <n> (1-based chip number)", Tone::Warn);
                return;
            }
        };
        if index == 0 || index > self.pending_attachments.len() {
            self.push_line(
                format!(
                    "image #{index} does not exist · {} pending",
                    self.pending_attachments.len()
                ),
                Tone::Error,
            );
            return;
        }
        let removed = self.pending_attachments.remove(index - 1);
        self.push_line(format!("removed image {}", removed.name), Tone::Dim);
    }

    /// Removes every staged chip and any in-flight upload waiters.
    fn clear_image_attachments(&mut self) -> usize {
        let count = self.pending_attachments.len();
        self.pending_attachments.clear();
        self.attachment_uploads.clear();
        count
    }

    fn handle_rpc_response(&mut self, message: Value) {
        let Some(id) = message.get("id").and_then(Value::as_u64) else {
            return;
        };
        let menu_poll_response = self.menu_poll_request_ids.remove(&id);
        if let Some(draft) = self.pending_agent_sends.remove(&id) {
            if let Some(error) = message.get("error") {
                // Restore the draft only if the user has not started typing anew.
                if self.input.is_empty() {
                    self.input = draft;
                    self.cursor = self.input.chars().count();
                }
                let detail = error
                    .get("message")
                    .and_then(|value| value.as_str())
                    .unwrap_or("unknown error");
                if let Some(view) = self.agent_history.as_mut() {
                    view.error = Some(format!("send to {} failed: {detail}", view.name));
                } else {
                    self.push_line(format!("send to agent failed: {detail}"), Tone::Error);
                }
            }
            return;
        }
        if let Some(pending) = self.pending_turn_sends.remove(&id) {
            if let Some(error) = message.get("error") {
                // Restore the draft only if the user has not started typing anew.
                if self.input.is_empty() {
                    self.input = pending.draft;
                    self.cursor = self.input.chars().count();
                }
                let detail = error
                    .get("message")
                    .and_then(|value| value.as_str())
                    .unwrap_or("unknown error");
                self.push_line(format!("send failed: {detail}"), Tone::Error);
            } else if !pending.attachment_ids.is_empty() {
                // The daemon accepted the refs; their ids now live in the event
                // log. Remove exactly the chips this submit carried so images
                // staged afterwards are preserved. On RPC error the chips stay.
                let sent: HashSet<&str> =
                    pending.attachment_ids.iter().map(String::as_str).collect();
                self.pending_attachments
                    .retain(|attachment| !sent.contains(attachment.id.as_str()));
            }
            return;
        }
        if let Some(upload) = self.attachment_uploads.remove(&id) {
            if let Some(error) = message.get("error") {
                let detail = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown error");
                let mut message_text = format!("image upload failed for {}: {detail}", upload.name);
                if detail.contains("method not found") || detail.contains("attachment.put") {
                    message_text.push_str(" · the daemon may predate image attachments");
                }
                self.push_line(message_text, Tone::Error);
            } else {
                let meta = message
                    .get("result")
                    .and_then(attachments::parse_put_result);
                match meta {
                    Some(meta) => {
                        self.pending_attachments.push(PendingAttachment {
                            id: meta.id,
                            name: upload.name,
                            media_type: meta.media_type,
                            size: if meta.size > 0 {
                                meta.size
                            } else {
                                upload.size
                            },
                        });
                    }
                    None => self.push_line(
                        format!(
                            "image upload failed for {}: malformed response",
                            upload.name
                        ),
                        Tone::Error,
                    ),
                }
            }
            return;
        }
        if let Some(call_id) = self.pending_tool_details.remove(&id) {
            if let Some(error) = message.get("error") {
                self.push_line(
                    format!("could not load tool details for {call_id}: {error}"),
                    Tone::Error,
                );
            } else if let Some(result) = message.get("result") {
                self.apply_tool_details(&call_id, result);
            }
            return;
        }
        if let Some(pending) = self.pending_process_output.remove(&id) {
            if let Some(error) = message.get("error") {
                self.agent_history = Some(AgentHistoryView {
                    id: pending.id,
                    name: pending.name,
                    rows: Vec::new(),
                    scroll: 0,
                    error: Some(format!("process output failed: {error}")),
                    running_tools: HashSet::new(),
                    nested_tools: HashSet::new(),
                    pending_notifications: Vec::new(),
                    thinking_steps: ThinkingSteps::default(),
                });
                return;
            }
            let result = message.get("result");
            let output = result
                .and_then(|value| value.get("output"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let log_path = result
                .and_then(|value| value.get("logPath"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .or(pending.log_path);
            let mut rows = Vec::new();
            if let Some(path) = log_path {
                rows.push(Row {
                    text: format!("log: {path}"),
                    tone: Tone::Dim,
                    kind: RowKind::Plain,
                    block_id: None,
                    duration_ms: None,
                });
            }
            if output.trim().is_empty() {
                rows.push(Row {
                    text: "No output yet.".to_string(),
                    tone: Tone::Dim,
                    kind: RowKind::Plain,
                    block_id: None,
                    duration_ms: None,
                });
            } else {
                rows.extend(output.lines().map(|line| Row {
                    text: line.to_string(),
                    tone: Tone::Normal,
                    kind: RowKind::Plain,
                    block_id: None,
                    duration_ms: None,
                }));
            }
            self.agent_history = Some(AgentHistoryView {
                id: pending.id,
                name: pending.name,
                rows,
                scroll: 0,
                error: None,
                running_tools: HashSet::new(),
                nested_tools: HashSet::new(),
                pending_notifications: Vec::new(),
                thinking_steps: ThinkingSteps::default(),
            });
            return;
        }
        if let Some(agent_id) = self.pending_process_tasks.remove(&id) {
            if let Some(tasks) = message
                .get("result")
                .and_then(|result| result.get("tasks"))
                .and_then(Value::as_array)
            {
                let parsed = tasks.iter().filter_map(ProcessTask::from_value).collect();
                if agent_id == self.session_id {
                    self.process_tasks = parsed;
                } else {
                    self.agent_process_tasks.insert(agent_id, parsed);
                }
            }
            return;
        }
        if let Some(pending) = self.pending_agent_history.remove(&id) {
            if let Some(error) = message.get("error") {
                self.agent_history = Some(AgentHistoryView {
                    id: pending.id,
                    name: pending.name,
                    rows: Vec::new(),
                    scroll: 0,
                    error: Some(format!("agent.history failed: {error}")),
                    running_tools: HashSet::new(),
                    nested_tools: HashSet::new(),
                    pending_notifications: Vec::new(),
                    thinking_steps: ThinkingSteps::default(),
                });
                return;
            }
            if let Some(result) = message.get("result") {
                let events = result
                    .get("events")
                    .and_then(Value::as_array)
                    .or_else(|| result.as_array())
                    .cloned()
                    .unwrap_or_default();
                self.agent_history = Some(AgentHistoryView {
                    id: pending.id,
                    name: pending.name,
                    ..rows_from_agent_events(&events)
                });
            }
            return;
        }
        self.command_input_waiters
            .retain(|waiter_id| *waiter_id != id);
        if !self.pending_commands.remove(&id) {
            return;
        }
        if let Some(error) = message.get("error") {
            self.push_line(format!("command failed: {error}"), Tone::Error);
            if menu_poll_response {
                self.schedule_menu_poll_retry();
            }
            return;
        }
        let Some(result) = message.get("result") else {
            if menu_poll_response {
                self.schedule_menu_poll_retry();
            }
            return;
        };
        if let Some(commands) = result.get("commands").and_then(Value::as_array) {
            self.commands = commands.clone();
        }
        if let Some(actions) = result.get("actions").and_then(Value::as_array) {
            for action in actions {
                if menu_poll_response {
                    self.perform_client_action_with_menu_state(action, true);
                } else {
                    self.perform_client_action(action);
                }
            }
            if menu_poll_response {
                self.arm_menu_live_for_current();
            }
            self.refresh_commands();
        } else if menu_poll_response {
            self.arm_menu_live_for_current();
        }
    }

    pub fn refresh_commands(&mut self) {
        if self.session_id.is_empty() {
            return;
        }
        let id = self.send_rpc("command.list", json!({ "sessionId": self.session_id }));
        self.pending_commands.insert(id);
    }

    fn perform_client_action(&mut self, action: &Value) {
        self.perform_client_action_with_menu_state(action, false);
    }

    fn perform_client_action_with_menu_state(&mut self, action: &Value, preserve_menu_state: bool) {
        match action.get("type").and_then(Value::as_str) {
            Some("exit") => self.should_exit = true,
            Some("print") => {
                if let Some(text) = action.get("text").and_then(Value::as_str) {
                    self.push_line(text.to_string(), Tone::Normal);
                }
            }
            Some("menu") => {
                if preserve_menu_state && self.command_menu.is_none() {
                    // A poll can already be in flight when the user closes or
                    // switches away from the menu. Its late response must not
                    // resurrect a menu the user dismissed.
                    return;
                }
                if let Some(menu) = action.get("menu").cloned() {
                    self.command_menu = Some(menu);
                    if preserve_menu_state {
                        self.clamp_menu_index_to_filtered_count();
                    } else {
                        self.menu_index = 0;
                        self.menu_filter.clear();
                    }
                    self.arm_menu_live_for_current();
                }
            }
            Some("open-url") => {
                if let Some(url) = action.get("url").and_then(Value::as_str) {
                    // Route through the cross-platform opener (macOS `open`,
                    // Windows `cmd /C start`, Linux xdg-open) instead of always
                    // invoking the macOS-only `open` binary.
                    crate::open_url(url);
                }
            }
            _ => {}
        }
    }

    pub fn slash_command_matches(&self) -> Vec<&Value> {
        let trimmed = self.input.trim_start();
        let Some(rest) = trimmed.strip_prefix('/') else {
            return Vec::new();
        };
        if rest.chars().any(char::is_whitespace) {
            return Vec::new();
        }
        let prefix = rest.to_ascii_lowercase();
        let mut name_matches = Vec::new();
        let mut short_matches = Vec::new();
        let mut alias_matches = Vec::new();
        // Client-built-ins (e.g. `/image`) precede daemon commands so they stay
        // visible under the palette's 8-entry cap for the empty `/` prefix.
        for command in self.client_commands.iter().chain(self.commands.iter()) {
            let Some(name) = command.get("name").and_then(Value::as_str) else {
                continue;
            };
            let lower = name.to_ascii_lowercase();
            if lower.starts_with(&prefix) {
                name_matches.push(command);
                continue;
            }
            let short = name.rsplit(':').next().unwrap_or(name).to_ascii_lowercase();
            if name.contains(':') && short.starts_with(&prefix) {
                short_matches.push(command);
                continue;
            }
            let alias_match = command
                .get("aliases")
                .and_then(Value::as_array)
                .is_some_and(|aliases| {
                    aliases
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|alias| alias.to_ascii_lowercase().starts_with(&prefix))
                });
            if alias_match {
                alias_matches.push(command);
            }
        }
        name_matches
            .into_iter()
            .chain(short_matches)
            .chain(alias_matches)
            .take(8)
            .collect()
    }

    pub fn selected_slash_command(&self) -> Option<&Value> {
        let matches = self.slash_command_matches();
        matches
            .get(self.command_index.min(matches.len().saturating_sub(1)))
            .copied()
    }

    pub fn confirm_slash_command(&mut self, name: &str) {
        self.confirmed_command = Some(name.to_string());
    }

    pub fn clear_confirmed_command(&mut self) {
        self.confirmed_command = None;
    }

    pub fn filtered_menu_items(&self) -> Vec<Value> {
        let Some(menu) = self.command_menu.as_ref() else {
            return Vec::new();
        };
        let Some(items) = menu.get("items").and_then(Value::as_array) else {
            return Vec::new();
        };
        let filter = self.menu_filter.trim().to_ascii_lowercase();
        if filter.is_empty() {
            return items.clone();
        }
        items
            .iter()
            .filter(|item| {
                let label = item.get("label").and_then(Value::as_str).unwrap_or("");
                let detail = item.get("detail").and_then(Value::as_str).unwrap_or("");
                format!("{label} {detail}")
                    .to_ascii_lowercase()
                    .contains(&filter)
            })
            .cloned()
            .collect()
    }

    pub fn menu_item_count(&self) -> usize {
        self.filtered_menu_items().len()
    }

    pub fn clamp_menu_index_to_filtered_count(&mut self) {
        let count = self.menu_item_count();
        self.menu_index = if count == 0 {
            0
        } else {
            self.menu_index.min(count.saturating_sub(1))
        };
    }

    pub fn parse_menu_provider(command: &str) -> Option<String> {
        let provider = command.trim().strip_prefix("model #")?.trim();
        (!provider.is_empty()).then(|| provider.to_string())
    }

    fn parse_reload_provider(command: &str) -> Option<String> {
        let provider = command.trim().strip_prefix("model reload")?.trim();
        (!provider.is_empty()).then(|| provider.to_string())
    }

    pub fn model_reload_command(provider: &str) -> String {
        format!("model reload {}", provider.trim())
    }

    fn active_menu_tab_command(&self) -> Option<String> {
        let menu = self.command_menu.as_ref()?;
        if let Some(tabs) = menu.get("tabs").and_then(Value::as_array) {
            if !tabs.is_empty() {
                let active = tabs
                    .iter()
                    .position(|tab| tab.get("active").and_then(Value::as_bool) == Some(true))
                    .unwrap_or(0);
                if let Some(command) = tabs
                    .get(active)
                    .and_then(|tab| tab.get("command"))
                    .and_then(Value::as_str)
                {
                    return Some(command.to_string());
                }
            }
        }
        // A single-provider menu omits tabs; derive its provider from the reload row
        // so `r` and live polling still work.
        let items = menu.get("items").and_then(Value::as_array)?;
        for item in items {
            if let Some(command) = item.get("command").and_then(Value::as_str) {
                if let Some(provider) = Self::parse_reload_provider(command) {
                    return Some(format!("model #{provider}"));
                }
            }
        }
        None
    }

    pub fn reload_active_menu_provider(&mut self) {
        let Some(command) = self.active_menu_tab_command() else {
            return;
        };
        let Some(provider) = Self::parse_menu_provider(&command) else {
            return;
        };
        self.run_command_silent(&Self::model_reload_command(&provider));
    }

    pub fn menu_is_live(&self) -> bool {
        self.command_menu
            .as_ref()
            .is_some_and(|menu| menu.get("live").and_then(Value::as_object).is_some())
    }

    pub fn menu_has_loading_item(&self) -> bool {
        self.command_menu
            .as_ref()
            .and_then(|menu| menu.get("items").and_then(Value::as_array))
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item.get("loading").and_then(Value::as_bool) == Some(true))
            })
    }

    pub fn menu_animation_active(&self) -> bool {
        self.menu_is_live() || self.menu_has_loading_item()
    }

    pub fn menu_poll_interval_ms(menu: &Value) -> u64 {
        let Some(live) = menu.get("live").and_then(Value::as_object) else {
            return 1_000;
        };
        live.get("pollMs")
            .and_then(|value| {
                value
                    .as_u64()
                    .or_else(|| value.as_f64().map(|ms| ms.max(0.0) as u64))
            })
            .unwrap_or(1_000)
    }

    pub fn arm_menu_live(&mut self, menu: &Value) {
        if menu.get("live").and_then(Value::as_object).is_some() {
            self.menu_poll_ms = Self::menu_poll_interval_ms(menu);
            self.menu_live_deadline =
                Some(Instant::now() + Duration::from_millis(self.menu_poll_ms));
        } else {
            self.menu_live_deadline = None;
        }
    }

    fn arm_menu_live_for_current(&mut self) {
        if let Some(menu) = self.command_menu.clone() {
            self.arm_menu_live(&menu);
        }
    }

    fn schedule_menu_poll_retry(&mut self) {
        if self.menu_is_live() {
            self.menu_live_deadline =
                Some(Instant::now() + Duration::from_millis(self.menu_poll_ms));
        }
    }

    /// Run the active tab command when a live menu's deadline is due.
    ///
    /// Returns true when a poll RPC was started. The response is tagged so its
    /// menu replacement preserves filter/selection state.
    pub fn poll_due_live_menu(&mut self, now: Instant) -> bool {
        if !self.menu_is_live() || !self.pending_commands.is_empty() {
            return false;
        }
        let Some(deadline) = self.menu_live_deadline else {
            return false;
        };
        if now < deadline {
            return false;
        }
        let Some(command) = self.active_menu_tab_command() else {
            self.menu_live_deadline = None;
            return false;
        };
        let Some(id) = self.run_command(&command, false) else {
            self.menu_live_deadline = None;
            return false;
        };
        self.menu_poll_request_ids.insert(id);
        self.menu_live_deadline = None;
        true
    }

    pub fn close_command_menu(&mut self) {
        self.command_menu = None;
        self.menu_live_deadline = None;
    }

    pub fn run_menu_tab(&mut self, next: bool) {
        let Some(menu) = self.command_menu.clone() else {
            return;
        };
        let Some(tabs) = menu.get("tabs").and_then(Value::as_array) else {
            return;
        };
        if tabs.is_empty() {
            return;
        }
        let active = tabs
            .iter()
            .position(|tab| tab.get("active").and_then(Value::as_bool) == Some(true))
            .unwrap_or(0);
        let index = if next {
            (active + 1) % tabs.len()
        } else {
            (active + tabs.len() - 1) % tabs.len()
        };
        if let Some(command) = tabs[index].get("command").and_then(Value::as_str) {
            let command = command.to_string();
            self.command_menu = None;
            self.menu_live_deadline = None;
            self.run_command_silent(&command);
        }
    }

    fn open_menu_form(&mut self, model: String, effort: String) {
        self.menu_form = Some(MenuForm {
            model,
            effort,
            context_window: self
                .context_limit
                .map(format_context_window_compact)
                .unwrap_or_default(),
            ratio: self.compaction_ratio.map(|ratio| ratio.to_string()).unwrap_or_else(|| "0.85".to_string()),
            active: 0,
            error: None,
        });
    }

    pub fn cancel_menu_form(&mut self) {
        self.menu_form = None;
        self.menu_form_cursor = None;
    }

    pub fn submit_menu_form(&mut self) {
        let Some(form) = self.menu_form.clone() else {
            return;
        };
        let Some(context_window) = parse_context_window_input(form.context_window.trim()) else {
            self.menu_form = Some(MenuForm {
                error: Some("context window: use an integer >= 1000, e.g. 200k or 1M".into()),
                ..form
            });
            return;
        };
        let Some(ratio) = parse_ratio_input(form.ratio.trim()) else {
            self.menu_form = Some(MenuForm {
                error: Some("compaction ratio: must be between 0 and 1, e.g. 0.6".into()),
                ..form
            });
            return;
        };
        self.compaction_ratio = Some(ratio);
        self.menu_form = None;
        self.menu_form_cursor = None;
        self.command_menu = None;
        self.menu_live_deadline = None;
        self.menu_filter.clear();
        self.run_command_silent(&format!(
            "model {} {} {}",
            form.model, form.effort, context_window
        ));
        self.run_command_silent(&format!("compaction-ratio {ratio}"));
    }

    pub fn run_selected_menu_item(&mut self) {
        let items = self.filtered_menu_items();
        if items.is_empty() {
            self.command_menu = None;
            return;
        }
        let index = self.menu_index.min(items.len().saturating_sub(1));
        let Some(item) = items.get(index) else {
            return;
        };
        if let Some(command) = item.get("command").and_then(Value::as_str) {
            let command = command.to_string();
            if let Some(rest) = command.strip_prefix("tui:form ") {
                let mut parts = rest.split_whitespace();
                let model = parts.next().unwrap_or("").to_string();
                let effort = parts.next().unwrap_or("default").to_string();
                self.open_menu_form(model, effort);
                return;
            }
            self.command_menu = None;
            self.menu_live_deadline = None;
            self.menu_filter.clear();
            self.run_command_silent(&command);
        }
    }
}

fn parse_plan_steps(value: &Value) -> Option<Vec<PlanStep>> {
    let items = value.get("plan")?.as_array()?;
    if items.is_empty() {
        return None;
    }
    items
        .iter()
        .map(|item| {
            let text = item.get("step")?.as_str()?.trim().to_string();
            if text.is_empty() {
                return None;
            }
            let status = match item.get("status")?.as_str()? {
                "pending" => PlanStatus::Pending,
                "in_progress" => PlanStatus::InProgress,
                "completed" => PlanStatus::Completed,
                _ => return None,
            };
            Some(PlanStep { text, status })
        })
        .collect()
}

fn format_context_window_compact(tokens: u64) -> String {
    if tokens >= 1_000_000 && tokens.is_multiple_of(1_000_000) {
        format!("{}M", tokens / 1_000_000)
    } else if tokens >= 1_000 && tokens.is_multiple_of(1_000) {
        format!("{}k", tokens / 1_000)
    } else {
        tokens.to_string()
    }
}

fn parse_context_window_input(input: &str) -> Option<u64> {
    let value = input.trim().to_ascii_lowercase();
    let (number, multiplier) = if let Some(prefix) = value.strip_suffix('k') {
        (prefix, 1_000.0)
    } else if let Some(prefix) = value.strip_suffix('m') {
        (prefix, 1_000_000.0)
    } else {
        (value.as_str(), 1.0)
    };
    let amount: f64 = number.parse().ok()?;
    let tokens = (amount * multiplier).round() as u64;
    (tokens >= 1_000).then_some(tokens)
}

fn parse_ratio_input(input: &str) -> Option<f64> {
    let ratio: f64 = input.trim().parse().ok()?;
    (0.0..=1.0).contains(&ratio).then_some(ratio)
}

/// Extracts the human-readable reason from an ApprovalGuard JSON object.
pub fn guard_reason_from(value: &Value) -> Option<String> {
    value
        .get("guard")?
        .get("reason")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

#[derive(Debug, Clone, Default)]
struct ThinkingStep {
    started_at: Option<u64>,
    tokens: Option<u64>,
}

type ThinkingSteps = HashMap<(String, u64), ThinkingStep>;

/// Live and replayed streams both log usage before the message. Consume it
/// even on an empty message: a retry can use the same turn and step number.
fn thinking_row(
    steps: &mut ThinkingSteps,
    event: &Value,
    kind: &str,
    live_start: Option<Instant>,
) -> Option<Row> {
    let key = || {
        (
            str_field(event, "turnId").unwrap_or_default().to_owned(),
            event.get("step").and_then(Value::as_u64).unwrap_or(0),
        )
    };
    let at = || event.get("at").and_then(Value::as_u64);
    match kind {
        "step/started" => {
            steps.insert(
                key(),
                ThinkingStep {
                    started_at: at(),
                    tokens: None,
                },
            );
        }
        "model/usage" => {
            steps.entry(key()).or_default().tokens =
                event.pointer("/usage/reasoning").and_then(Value::as_u64);
        }
        "model/attempt" => {
            steps.remove(&key());
        }
        "turn/completed" => steps.clear(),
        "model/message" => {
            let step = steps.remove(&key()).unwrap_or_default();
            let text = event.pointer("/message/reasoning")?.as_str()?;
            if text.trim().is_empty() {
                return None;
            }
            let duration_ms = live_start
                .map(|t| t.elapsed().as_millis())
                .or_else(|| Some(at()?.saturating_sub(step.started_at?) as u128));
            let session = str_field(event, "sessionId").unwrap_or_default();
            let seq = event.get("seq").and_then(Value::as_u64).unwrap_or_default();
            return Some(Row {
                text: text.to_owned(),
                tone: Tone::Dim,
                kind: RowKind::Reasoning {
                    tokens: step.tokens,
                },
                block_id: Some(format!("reasoning-{session}-{seq}")),
                duration_ms,
            });
        }
        _ => {}
    }
    None
}

fn rows_from_agent_events(events: &[Value]) -> AgentHistoryView {
    let mut view = AgentHistoryView::default();
    for event in events {
        append_agent_event_row(&mut view, event);
    }
    view
}

fn append_agent_event_row(view: &mut AgentHistoryView, event: &Value) {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    let rows = &mut view.rows;
    let running = &mut view.running_tools;
    let nested = &mut view.nested_tools;
    let thinking = thinking_row(&mut view.thinking_steps, event, kind, None);
    match kind {
        "input/accepted" if is_notification(event) => {
            if let Some(input) = PendingInput::notification(event) {
                view.pending_notifications.push(input);
            }
        }
        "turn/started" | "turn/steered" => {
            for id in input_ids(event) {
                if let Some(pos) = view
                    .pending_notifications
                    .iter()
                    .position(|item| item.id == id)
                {
                    let item = view.pending_notifications.remove(pos);
                    if let PendingKind::Notification(label) = item.kind {
                        rows.extend(delivered_notification(&label, &item.text));
                    }
                }
            }
        }
        "input/accepted" => rows.push(Row {
            text: format!(
                "❯ {}",
                event.get("text").and_then(Value::as_str).unwrap_or("")
            ),
            tone: Tone::User,
            kind: RowKind::Plain,
            block_id: None,
            duration_ms: None,
        }),
        "model/message" if event.get("partial").and_then(Value::as_bool) != Some(true) => {
            let Some(message) = event.get("message") else {
                return;
            };
            let text = message.get("text").and_then(Value::as_str).unwrap_or("");
            if !text.trim().is_empty() {
                rows.push(Row {
                    text: text.to_string(),
                    tone: Tone::Normal,
                    kind: RowKind::Markdown,
                    block_id: None,
                    duration_ms: None,
                });
            } else if let Some(row) = thinking {
                rows.push(row);
            }
        }
        "model/attempt" => rows.push(Row {
            text: format!(
                "✗ model error: {}",
                event.get("error").and_then(Value::as_str).unwrap_or("")
            ),
            tone: Tone::Error,
            kind: RowKind::Plain,
            block_id: None,
            duration_ms: None,
        }),
        "tool/requested" => {
            let call_id = str_field(event, "callId").unwrap_or_default().to_string();
            let name = str_field(event, "name").unwrap_or("tool").to_string();
            running.insert(call_id.clone());
            if event.get("parent").and_then(Value::as_str).is_some() {
                nested.insert(call_id.clone());
            }
            rows.push(Row {
                text: format!(
                    "⏺ {name} {}",
                    preview(event.get("args").unwrap_or(&Value::Null), 4_000)
                ),
                tone: Tone::Tool,
                kind: RowKind::Tool,
                block_id: Some(call_id),
                duration_ms: None,
            });
        }
        "tool/result" => {
            let call_id = str_field(event, "callId").unwrap_or_default().to_string();
            running.remove(&call_id);
            let result = event.get("result").cloned().unwrap_or(Value::Null);
            let status = result
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let summary = if status == "ok" {
                format!(
                    "⎿ ok {}",
                    preview(result.get("output").unwrap_or(&Value::Null), 20_000)
                )
            } else {
                format!(
                    "⎿ {} {}",
                    result
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("error"),
                    result.get("message").and_then(Value::as_str).unwrap_or("")
                )
            };
            if let Some(row) = rows.iter_mut().rev().find(|row| {
                row.kind == RowKind::Tool && row.block_id.as_deref() == Some(call_id.as_str())
            }) {
                row.text.push('\n');
                row.text.push_str(&summary);
            } else {
                rows.push(Row {
                    text: format!("⏺ tool\n{summary}"),
                    tone: if status == "ok" {
                        Tone::Ok
                    } else {
                        Tone::Error
                    },
                    kind: RowKind::Tool,
                    block_id: Some(call_id),
                    duration_ms: None,
                });
            }
        }
        "approval/resolved" => {
            let decision = match str_field(event, "decision").unwrap_or("resolved") {
                "allow" => "allowed",
                "deny" => "denied",
                other => other,
            };
            let by = str_field(event, "by").unwrap_or("unknown");
            let call_id = str_field(event, "callId").unwrap_or_default();
            let approval_line = format!("⎿ {decision} by {by}");
            if let Some(row) = rows
                .iter_mut()
                .rev()
                .find(|row| row.kind == RowKind::Tool && row.block_id.as_deref() == Some(call_id))
            {
                let first_line_end = row.text.find('\n').unwrap_or(row.text.len());
                row.text
                    .insert_str(first_line_end, &format!("\n{approval_line}"));
            } else {
                rows.push(Row {
                    text: approval_line,
                    tone: Tone::Dim,
                    kind: RowKind::Plain,
                    block_id: None,
                    duration_ms: None,
                });
            }
        }
        "turn/completed" => {
            let outcome = event.pointer("/outcome/status").and_then(Value::as_str);
            if outcome == Some("failed") {
                rows.push(Row {
                    text: format!(
                        "✗ turn failed: {}",
                        event
                            .pointer("/outcome/error")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                    ),
                    tone: Tone::Error,
                    kind: RowKind::Plain,
                    block_id: None,
                    duration_ms: None,
                });
            } else if outcome == Some("interrupted") {
                rows.push(Row {
                    text: "⚠ interrupted".to_string(),
                    tone: Tone::Warn,
                    kind: RowKind::Plain,
                    block_id: None,
                    duration_ms: None,
                });
            }
        }
        "session/resumed" => rows.push(Row {
            text: "· session resumed".to_string(),
            tone: Tone::Dim,
            kind: RowKind::Plain,
            block_id: None,
            duration_ms: None,
        }),
        _ => {}
    }
}

pub fn preview(value: &Value, max: usize) -> String {
    let text = match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max {
        collapsed
    } else {
        let mut end = max.saturating_sub(1);
        while !collapsed.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}…", &collapsed[..end])
    }
}

#[cfg(test)]
mod user_input_tests {
    use super::*;

    fn state() -> UserInputState {
        UserInputState {
            request_id: "ui_1".to_string(),
            session_id: None,
            header: None,
            question: "A or B?".to_string(),
            options: vec![
                UserInputOption {
                    label: "A".to_string(),
                    description: None,
                },
                UserInputOption {
                    label: "B".to_string(),
                    description: None,
                },
            ],
            allow_supplement: true,
            selected: 0,
            composing: false,
            draft: String::new(),
            draft_cursor: 0,
        }
    }

    #[test]
    fn arrow_selection_wraps_through_supplement() {
        let mut input = state();
        assert_eq!(input.row_count(), 3);
        input.move_selection(1);
        assert_eq!(input.selected, 1);
        input.move_selection(1);
        assert_eq!(input.selected, 2);
        input.move_selection(1);
        assert_eq!(input.selected, 0);
        input.move_selection(-1);
        assert_eq!(input.selected, 2);
    }

    #[test]
    fn digit_selection_rejects_out_of_range() {
        let mut input = state();
        assert!(input.choose_digit(2));
        assert_eq!(input.selected, 1);
        assert!(!input.choose_digit(9));
        assert_eq!(input.selected, 1);
    }

    #[test]
    fn typed_supplement_edits_cjk_text() {
        let mut input = state();
        input.begin_compose();
        input.insert_char('补');
        input.insert_char('充');
        assert_eq!(input.draft, "补充");
        input.move_cursor(-1);
        input.backspace();
        assert_eq!(input.draft, "充");
    }

    fn approval(id: &str) -> Approval {
        Approval {
            request_id: id.to_string(),
            title: format!("tool {id}"),
            session_id: None,
            guard_reason: None,
        }
    }

    #[test]
    fn parallel_approvals_queue_instead_of_overwriting() {
        let (writer, _reader) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));

        app.enqueue_approval(approval("a"));
        app.enqueue_approval(approval("b"));
        app.enqueue_approval(approval("c"));
        assert_eq!(
            app.current_approval().map(|a| a.request_id.as_str()),
            Some("a")
        );
        assert_eq!(app.approvals.len(), 3);

        // Resolving a background request removes it without changing the visible head.
        app.resolve_approval("b");
        assert_eq!(
            app.current_approval().map(|a| a.request_id.as_str()),
            Some("a")
        );
        assert_eq!(app.approvals.len(), 2);

        app.resolve_approval("a");
        assert_eq!(
            app.current_approval().map(|a| a.request_id.as_str()),
            Some("c")
        );
        assert_eq!(app.approval_selected, 0);
    }

    #[test]
    fn simultaneous_user_inputs_also_queue() {
        let (writer, _reader) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        let mut first = state();
        first.request_id = "ui-a".to_string();
        let mut second = state();
        second.request_id = "ui-b".to_string();

        app.enqueue_user_input(first);
        app.enqueue_user_input(second);
        assert_eq!(
            app.user_input.as_ref().map(|x| x.request_id.as_str()),
            Some("ui-a")
        );
        assert_eq!(app.waiting_user_inputs.len(), 1);

        app.resolve_user_input("ui-a");
        assert_eq!(
            app.user_input.as_ref().map(|x| x.request_id.as_str()),
            Some("ui-b")
        );
    }
}

#[cfg(test)]
mod plan_tests {
    use super::*;

    fn test_app() -> App {
        let (writer, _reader) = crate::transport::test_pair().expect("unix socket pair");
        App::new("/tmp".to_string(), writer, json!({}))
    }

    #[test]
    fn plan_updates_from_tool_request_and_result_then_clears_on_completion() {
        let mut app = test_app();
        app.apply_event(&json!({"seq": 1, "type": "turn/started"}));
        app.apply_event(&json!({
            "seq": 2,
            "type": "tool/requested",
            "callId": "plan-1",
            "name": "update_plan",
            "args": {"plan": [
                {"step": "inspect", "status": "in_progress"},
                {"step": "implement", "status": "pending"}
            ]}
        }));
        assert_eq!(app.plan_steps.len(), 2);
        assert_eq!(app.plan_steps[0].status, PlanStatus::InProgress);

        app.apply_event(&json!({
            "seq": 3,
            "type": "tool/result",
            "callId": "plan-1",
            "result": {
                "status": "ok",
                "output": {"plan": [
                    {"step": "inspect", "status": "completed"},
                    {"step": "implement", "status": "in_progress"}
                ]}
            }
        }));
        assert_eq!(app.plan_steps[0].status, PlanStatus::Completed);
        assert_eq!(app.plan_steps[1].status, PlanStatus::InProgress);

        app.apply_event(&json!({
            "seq": 4,
            "type": "turn/completed",
            "outcome": {"status": "completed"}
        }));
        assert!(app.plan_steps.is_empty());
        assert_eq!(app.latest_plan_call_id, None);
    }

    #[test]
    fn failed_or_interrupted_turn_clears_plan() {
        for outcome in ["failed", "interrupted"] {
            let mut app = test_app();
            app.plan_steps = vec![PlanStep {
                text: "stale".to_string(),
                status: PlanStatus::InProgress,
            }];
            app.apply_event(&json!({
                "seq": 1,
                "type": "turn/completed",
                "outcome": {"status": outcome, "error": "boom"}
            }));
            assert!(app.plan_steps.is_empty(), "{outcome} should clear plan");
        }
    }
}

#[cfg(test)]
mod resume_duration_tests {
    use super::*;

    fn test_app() -> App {
        let (writer, _reader) = crate::transport::test_pair().expect("unix socket pair");
        App::new("/tmp".to_string(), writer, json!({}))
    }

    #[test]
    fn speed_pairs_output_only_with_positive_generation_window() {
        let mut app = test_app();
        // Timed request: 200 output over 1000 ms.
        app.apply_event(
            &json!({"seq": 1, "type": "model/usage", "turnId": "t", "step": 0,
            "usage": {"input": 10, "output": 200}, "timing": {"generationMs": 1000}}),
        );
        // Legacy event without timing: output stays in the total but not the speed numerator.
        app.apply_event(
            &json!({"seq": 2, "type": "model/usage", "turnId": "t", "step": 1,
            "usage": {"input": 9000, "output": 9000}}),
        );
        // Zero-length window is excluded from both paired counters.
        app.apply_event(
            &json!({"seq": 3, "type": "model/usage", "turnId": "t", "step": 2,
            "usage": {"input": 10, "output": 50}, "timing": {"generationMs": 0}}),
        );
        assert_eq!(app.output_tokens, 9250);
        assert_eq!(app.timed_output, 200);
        assert_eq!(app.output_generation_ms, 1000);
    }

    #[test]
    fn agent_history_reasoning_duration_uses_event_timestamps() {
        let events = vec![
            json!({"seq": 1, "at": 1_000, "type": "step/started", "turnId": "turn-1", "step": 0}),
            json!({"seq": 2, "type": "model/usage", "turnId": "turn-1", "step": 0,
                "usage": {"reasoning": 87}}),
        ];
        let mut view = rows_from_agent_events(&events);
        // The history RPC can end between the usage and the live message.
        append_agent_event_row(
            &mut view,
            &json!({
                "seq": 3, "at": 2_234, "type": "model/message", "turnId": "turn-1", "step": 0,
                "message": {"text": "", "reasoning": "pondering"}
            }),
        );
        let reasoning = view.rows.first().expect("reasoning row");
        assert_eq!(reasoning.kind, RowKind::Reasoning { tokens: Some(87) });
        assert_eq!(reasoning.duration_ms, Some(1_234));
    }

    #[test]
    fn replayed_resume_events_restore_reasoning_duration() {
        let mut app = test_app();
        app.apply_attach(json!({
            "sessionId": "session-1",
            "lastSeq": 2,
            "events": [
                {"seq": 1, "at": 5_000, "type": "step/started", "turnId": "turn-1", "step": 0},
                {"seq": 2, "at": 6_500, "type": "model/message", "turnId": "turn-1", "step": 0,
                 "message": {"text": "", "reasoning": "pondering"}}
            ]
        }));
        let reasoning = app
            .rows
            .iter()
            .find(|row| matches!(row.kind, RowKind::Reasoning { .. }))
            .expect("replayed reasoning row");
        assert_eq!(reasoning.duration_ms, Some(1_500));
    }

    #[test]
    fn replayed_reasoning_usage_is_per_request_and_never_creates_an_empty_block() {
        let mut app = test_app();
        app.apply_attach(json!({
            "sessionId": "session-1",
            "events": [
                {"type":"model/usage", "turnId":"t", "step":0, "usage":{"reasoning":17}},
                {"type":"model/message", "turnId":"t", "step":0, "message":{"reasoning":"first"}},
                {"type":"model/usage", "turnId":"t", "step":1, "usage":{"reasoning":22}},
                {"type":"model/message", "turnId":"t", "step":1, "message":{"reasoning":"  "}},
                {"type":"model/message", "turnId":"t", "step":1, "message":{"reasoning":"retry"}},
                {"type":"model/usage", "turnId":"t", "step":2, "usage":{"reasoning":30}},
                {"type":"model/message", "turnId":"t", "step":2, "message":{"reasoning":"last"}}
            ]
        }));
        let counts: Vec<_> = app
            .rows
            .iter()
            .filter_map(|row| match row.kind {
                RowKind::Reasoning { tokens } => Some(tokens),
                _ => None,
            })
            .collect();
        assert_eq!(counts, [Some(17), None, Some(30)]);
        assert_eq!(app.reasoning_tokens, 69);
    }

    #[test]
    fn streaming_reasoning_counts_past_preview_trimming_and_resets_on_interrupt() {
        let mut app = test_app();
        for text in ["测".repeat(4_000), "试".into()] {
            app.handle_server_message(
                json!({"method":"session.reasoning", "params":{"text":text}}),
            );
        }
        assert!(app.stream_reasoning.len() < 12_000);
        assert_eq!(app.stream_reasoning_bytes, 12_003);
        app.apply_event(&json!({"type":"turn/completed", "outcome":{"status":"interrupted"}}));
        assert_eq!(app.stream_reasoning_bytes, 0);
        assert!(app.stream_reasoning.is_empty());
    }
}

#[cfg(test)]
mod transcript_selection_tests {
    use super::*;

    fn app_with_lines(lines: Vec<&str>) -> App {
        let (writer, _reader) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.transcript_origin_x = 0;
        app.transcript_origin_y = 0;
        app.transcript_window_start = 0;
        app.transcript_lines = lines.into_iter().map(str::to_string).collect();
        app
    }

    fn drag(app: &mut App, start: (u16, u16), end: (u16, u16)) {
        app.begin_transcript_selection(start.0, start.1);
        app.extend_transcript_selection(end.0, end.1);
    }

    #[test]
    fn cross_line_keeps_hard_line_breaks_and_partial_ends() {
        let mut app = app_with_lines(vec!["first line alpha", "second line beta", "third gamma"]);
        drag(&mut app, (6, 0), (10, 2));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("line alpha\nsecond line beta\nthird gamm")
        );
    }

    #[test]
    fn cross_line_selects_every_middle_line_verbatim() {
        let mut app = app_with_lines(vec!["aaa", "bbb", "ccc", "ddd"]);
        drag(&mut app, (0, 0), (3, 3));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("aaa\nbbb\nccc\nddd")
        );
    }

    #[test]
    fn upward_cross_line_selection_normalizes_range() {
        let mut app = app_with_lines(vec!["abcdefghij", "klmnopqrst"]);
        drag(&mut app, (4, 1), (2, 0));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("cdefghij\nklmn")
        );
    }

    #[test]
    fn wide_glyph_lines_map_cells_to_whole_characters() {
        // Each CJK glyph is two cells; selecting through the last glyph must
        // not lose it and must not split a glyph.
        let mut app = app_with_lines(vec!["中文第一行", "中文第二行"]);
        drag(&mut app, (0, 0), (10, 1));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("中文第一行\n中文第二行")
        );

        let mut app = app_with_lines(vec!["中文第二行内容测试"]);
        drag(&mut app, (0, 0), (18, 0));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("中文第二行内容测试")
        );
    }

    #[test]
    fn identical_anchor_and_head_is_not_a_selection() {
        let mut app = app_with_lines(vec!["abc"]);
        app.begin_transcript_selection(1, 0);
        assert!(app.selected_transcript_text().is_none());
    }

    fn app_with_meta(lines: Vec<&str>, meta: Vec<crate::markdown::TranscriptLineMeta>) -> App {
        let mut app = app_with_lines(lines);
        app.transcript_meta = meta;
        app
    }

    #[test]
    fn soft_wrapped_latin_lines_rejoin_with_a_space() {
        use crate::markdown::LineJoin;
        let mut app = app_with_meta(
            vec!["one two", "three four"],
            vec![
                crate::markdown::TranscriptLineMeta {
                    join: LineJoin::SoftSpace,
                    code: false,
                },
                crate::markdown::TranscriptLineMeta::default(),
            ],
        );
        drag(&mut app, (0, 0), (100, 1));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("one two three four")
        );
    }

    #[test]
    fn soft_wrapped_cjk_lines_glue_without_space() {
        use crate::markdown::LineJoin;
        let mut app = app_with_meta(
            vec!["中文第一", "行内容"],
            vec![
                crate::markdown::TranscriptLineMeta {
                    join: LineJoin::SoftGlue,
                    code: false,
                },
                crate::markdown::TranscriptLineMeta::default(),
            ],
        );
        drag(&mut app, (0, 0), (100, 1));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("中文第一行内容")
        );
    }

    #[test]
    fn code_lines_drop_only_the_leading_padding_space() {
        let code = crate::markdown::TranscriptLineMeta {
            join: crate::markdown::LineJoin::Hard,
            code: true,
        };
        // Stored code line = one padding cell + source with its own indentation.
        let mut app = app_with_meta(vec![" code()", "     nested()"], vec![code, code]);
        drag(&mut app, (0, 0), (100, 1));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("code()\n    nested()")
        );
    }

    #[test]
    fn missing_meta_falls_back_to_hard_newlines() {
        // Tests/older callers that only populate transcript_lines keep the
        // historical newline-joined behavior.
        let mut app = app_with_lines(vec!["aaa", "bbb"]);
        drag(&mut app, (0, 0), (3, 1));
        assert_eq!(app.selected_transcript_text().as_deref(), Some("aaa\nbbb"));
    }
}

#[cfg(test)]
mod agent_send_tests {
    use super::*;
    use std::io::BufRead;

    fn app_with_reader() -> (App, crate::transport::Stream) {
        let (writer, reader) = crate::transport::test_pair().expect("stream pair");
        let mut app = App::new("/tmp".to_string(), writer, serde_json::json!({}));
        app.session_id = "root-session".to_string();
        (app, reader)
    }

    #[test]
    fn submits_to_viewed_agent_via_agent_send() {
        let (mut app, reader) = app_with_reader();
        app.agent_history = Some(AgentHistoryView {
            id: "child-123".to_string(),
            name: "researcher".to_string(),
            rows: Vec::new(),
            scroll: 0,
            error: None,
            running_tools: HashSet::new(),
            nested_tools: HashSet::new(),
            pending_notifications: Vec::new(),
            thinking_steps: ThinkingSteps::default(),
        });
        app.input = "keep going".to_string();
        app.cursor = app.input.chars().count();
        app.submit_input();

        let mut line = String::new();
        std::io::BufReader::new(reader)
            .read_line(&mut line)
            .unwrap();
        let frame: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(frame["method"], "agent.send");
        assert_eq!(frame["params"]["sessionId"], "root-session");
        assert_eq!(frame["params"]["agentId"], "child-123");
        assert_eq!(frame["params"]["text"], "keep going");
        // Composer cleared and the pending draft tracked for error restore.
        assert!(app.input.is_empty());
        assert_eq!(app.pending_agent_sends.len(), 1);
    }

    #[test]
    fn submits_to_root_without_agent_view() {
        let (mut app, reader) = app_with_reader();
        app.input = "hello".to_string();
        app.cursor = app.input.chars().count();
        app.submit_input();

        let mut line = String::new();
        std::io::BufReader::new(reader)
            .read_line(&mut line)
            .unwrap();
        let frame: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(frame["method"], "turn.submit");
        assert_eq!(frame["params"]["sessionId"], "root-session");
        assert_eq!(frame["params"]["text"], "hello");
    }

    #[test]
    fn agent_send_error_restores_draft_and_sets_view_error() {
        let (mut app, _reader) = app_with_reader();
        let view = AgentHistoryView {
            id: "child-1".to_string(),
            name: "r".to_string(),
            rows: Vec::new(),
            scroll: 0,
            error: None,
            running_tools: HashSet::new(),
            nested_tools: HashSet::new(),
            pending_notifications: Vec::new(),
            thinking_steps: ThinkingSteps::default(),
        };
        app.agent_history = Some(view);
        app.input = "draft".to_string();
        app.cursor = 5;
        app.submit_input();
        let id = *app.pending_agent_sends.keys().next().unwrap();
        app.handle_rpc_response(serde_json::json!({
            "jsonrpc": "2.0", "id": id,
            "error": { "code": -32000, "message": "agent is not open" }
        }));
        assert_eq!(app.input, "draft");
        assert_eq!(app.cursor, 5);
        assert!(app
            .agent_history
            .as_ref()
            .unwrap()
            .error
            .as_deref()
            .unwrap()
            .contains("agent is not open"));
        assert!(app.pending_agent_sends.is_empty());
    }
}

#[cfg(test)]
mod steer_tests {
    use super::*;
    use std::io::BufRead;

    fn app_with_pair() -> (App, std::io::BufReader<crate::transport::Stream>) {
        let (writer, reader) = crate::transport::test_pair().expect("socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.session_id = "sess".to_string();
        (app, std::io::BufReader::new(reader))
    }

    fn read_frame(reader: &mut impl BufRead) -> Value {
        let mut line = String::new();
        reader.read_line(&mut line).expect("frame line");
        serde_json::from_str(line.trim()).expect("json frame")
    }

    #[test]
    fn enter_steers_when_running_and_capable() {
        let (mut app, mut reader) = app_with_pair();
        app.running = true;
        app.set_server_capabilities(&json!({ "capabilities": ["session.steer"] }));
        app.input = "fix it".to_string();
        app.submit_input();
        let frame = read_frame(&mut reader);
        assert_eq!(frame["method"], "turn.steer");
        assert_eq!(frame["params"]["text"], "fix it");
        assert!(frame["params"]["clientMessageId"].is_string());
        assert!(app.input.is_empty());
    }

    #[test]
    fn enter_submits_when_running_without_capability() {
        let (mut app, mut reader) = app_with_pair();
        app.running = true;
        app.input = "go".to_string();
        app.submit_input();
        assert_eq!(read_frame(&mut reader)["method"], "turn.submit");
    }

    #[test]
    fn recognizes_canonical_turn_steer_capability() {
        let (writer, _reader) = crate::transport::test_pair().expect("socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.set_server_capabilities(&json!({ "capabilities": ["turn.steer"] }));
        assert!(app.steer_capable);
    }

    #[test]
    fn tab_always_queues_as_submit() {
        let (mut app, mut reader) = app_with_pair();
        app.running = true;
        app.steer_capable = true;
        app.input = "later".to_string();
        app.submit_queued();
        assert_eq!(read_frame(&mut reader)["method"], "turn.submit");
    }

    #[test]
    fn pending_dock_tracks_steer_and_queue_and_clears_on_delivery() {
        let (writer, _reader) = crate::transport::test_pair().expect("socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));

        // A steer is docked even if the running flag is not yet set, and is
        // removed when the kernel logs turn/steered.
        app.apply_event(&json!({ "seq": 1, "type": "input/accepted", "inputId": "i1", "intent": "steer", "text": "fix it" }));
        assert_eq!(app.steer_pending_count(), 1);
        assert_eq!(app.pending_inputs[0].kind, PendingKind::Steer);
        app.apply_event(&json!({ "seq": 2, "type": "turn/steered", "turnId": "turn_abc123", "inputIds": ["i1"] }));
        assert_eq!(app.steer_pending_count(), 0);
        // The injected steer gets a distinct transcript row with its text.
        assert!(app
            .rows
            .iter()
            .any(|row| row.text.contains("fix it") && row.tone == Tone::Steer));

        // A plain submit while running is a queue item until turn/started.
        app.running = true;
        app.apply_event(
            &json!({ "seq": 3, "type": "input/accepted", "inputId": "i2", "text": "later task" }),
        );
        assert_eq!(app.queue_pending_count(), 1);
        assert_eq!(app.pending_inputs[0].kind, PendingKind::Queue);
        app.apply_event(
            &json!({ "seq": 4, "type": "turn/started", "turnId": "t2", "inputIds": ["i2"] }),
        );
        assert_eq!(app.queue_pending_count(), 0);
        assert!(app.rows.iter().any(|row| row.text.contains("later task")));
    }

    #[test]
    fn peer_notification_waits_for_binding_without_touching_the_composer() {
        for (running, delivery, status) in [
            (false, "turn/started", "completed"),
            (true, "turn/steered", "failed"),
            (true, "turn/started", "killed"),
        ] {
            let (mut app, _reader) = app_with_pair();
            app.running = running;
            app.rows.clear();
            app.input = "draft".to_owned();
            app.command_input_waiters.push(41);
            let accepted = json!({"type":"input/accepted", "inputId":"n", "source":"peer", "intent":"notification", "notification":{"taskId":"t42","agentName":"worker","status":status}, "text":"raw\nresult"});
            app.apply_event(&accepted);
            assert!(app.rows.is_empty());
            assert_eq!(app.pending_inputs.len(), 1);
            assert_eq!(
                (app.steer_pending_count(), app.queue_pending_count()),
                (0, 0)
            );
            let binding = json!({"type":delivery,"inputIds":["n"]});
            app.apply_event(&binding);
            assert!(app.pending_inputs.is_empty());
            assert_eq!(app.rows.len(), 1);
            assert_eq!(
                app.rows[0].text,
                format!("◆ background task · {status} · worker · t42 · delivered\nraw\nresult")
            );
            assert!(app.rows.iter().all(|row| row.tone == Tone::Notification));
            assert_eq!(app.input, "draft");
            assert!(app.user_input.is_none());
            assert_eq!(app.command_input_waiters, [41]);
            let history = rows_from_agent_events(&[accepted, binding]);
            assert!(history.pending_notifications.is_empty());
            assert_eq!(history.rows[0].text, app.rows[0].text);
        }
    }

    #[test]
    fn snapshot_replaces_pending_notifications_and_preserves_user_provenance() {
        let (mut app, _reader) = app_with_pair();
        let snapshot = json!({"sessionId":"root", "state":"running", "snapshot":{
            "pendingNotifications":[{"inputId":"next", "text":"raw"}], "transcript":[
                {"kind":"notification", "text":"old", "notification":{"taskId":"job", "agentName":"a", "status":"completed"}},
                {"kind":"user", "text":"◆ background task · completed"}]}});
        app.apply_attach(snapshot.clone());
        app.apply_reattach(snapshot);
        assert_eq!(app.pending_inputs.len(), 1);
        assert_eq!(app.rows[0].tone, Tone::Notification);
        assert!(app.rows[0].text.ends_with("\nold"));
        assert_eq!(app.rows[1].tone, Tone::User);
        app.apply_event(&json!({"type":"input/accepted", "source":"user", "intent":"steer", "inputId":"u", "text":"◆ background task"}));
        app.apply_event(&json!({"type":"turn/steered", "inputIds":["u", "next"]}));
        assert_eq!(app.rows[2].tone, Tone::Steer);
        assert_eq!(app.rows[3].tone, Tone::Notification);
        assert!(app.rows[3].text.ends_with("\nraw"));
        assert!(app.pending_inputs.is_empty());
    }

    #[test]
    fn idle_submit_is_not_docked() {
        let (writer, _reader) = crate::transport::test_pair().expect("socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.apply_event(
            &json!({ "seq": 1, "type": "input/accepted", "inputId": "i1", "text": "hello" }),
        );
        assert!(app.pending_inputs.is_empty());
        assert!(app.rows.iter().any(|row| row.text.contains("hello")));
    }

    #[test]
    fn multiline_user_echo_remains_one_transcript_row() {
        let (mut app, _reader) = app_with_pair();
        app.apply_event(&json!({
            "seq": 1,
            "type": "input/accepted",
            "inputId": "i1",
            "text": "first line\nsecond line"
        }));

        let user_rows: Vec<_> = app
            .rows
            .iter()
            .filter(|row| row.tone == Tone::User)
            .collect();
        assert_eq!(user_rows.len(), 1);
        assert_eq!(user_rows[0].text, "❯ first line\nsecond line");
    }
}

#[cfg(test)]
mod image_attachment_tests {
    use super::*;
    use std::fs;
    use std::io::BufRead;
    use std::time::{SystemTime, UNIX_EPOCH};

    const PNG_BYTES: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02];

    fn app_with_pair() -> (App, std::io::BufReader<crate::transport::Stream>) {
        let (writer, reader) = crate::transport::test_pair().expect("socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.session_id = "sess-img".to_string();
        (app, std::io::BufReader::new(reader))
    }

    fn temp_png(name: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "unagent-model-img-{name}-{nanos}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, PNG_BYTES).unwrap();
        path
    }

    fn read_frame(reader: &mut impl BufRead) -> Value {
        let mut line = String::new();
        reader.read_line(&mut line).expect("frame line");
        serde_json::from_str(line.trim()).expect("json frame")
    }

    fn chip(id: &str, name: &str) -> PendingAttachment {
        PendingAttachment {
            id: id.to_string(),
            name: name.to_string(),
            media_type: "image/png".to_string(),
            size: 11,
        }
    }

    #[test]
    fn image_command_puts_each_file_and_adds_chip_after_ok_response() {
        let path = temp_png("photo.png");
        let (mut app, mut reader) = app_with_pair();
        app.run_command_line(&format!("/image \"{}\"", path.display()));

        let frame = read_frame(&mut reader);
        assert_eq!(frame["method"], "attachment.put");
        assert_eq!(frame["params"]["sessionId"], "sess-img");
        assert_eq!(frame["params"]["name"], "photo.png");
        assert_eq!(frame["params"]["mediaType"], "image/png");
        assert_eq!(
            frame["params"]["data"],
            crate::kitty_img::base64_encode(PNG_BYTES)
        );
        assert_eq!(app.attachment_uploads.len(), 1);

        let id = *app.attachment_uploads.keys().next().unwrap();
        app.handle_rpc_response(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {"attachment": {
                "id": "att_1", "mediaType": "image/png", "sha256": "ab",
                "size": PNG_BYTES.len(), "locator": "blob:ab", "name": "photo.png"
            }}
        }));
        assert_eq!(app.pending_attachments.len(), 1);
        assert_eq!(app.pending_attachments[0].id, "att_1");
        assert_eq!(app.pending_attachments[0].name, "photo.png");
        assert_eq!(app.pending_attachments[0].size, PNG_BYTES.len() as u64);
        assert!(app.attachment_uploads.is_empty());
        fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn image_command_reports_missing_or_non_image_files() {
        let (mut app, _reader) = app_with_pair();
        app.run_command_line("/image /definitely/not/here/unagent-x.png");
        assert!(app.pending_attachments.is_empty());
        assert!(app.attachment_uploads.is_empty());
        assert!(app
            .rows
            .iter()
            .any(|row| row.text.contains("cannot access")));

        let text_path = temp_png("notpng.png");
        fs::write(&text_path, b"plain text").unwrap();
        app.run_command_line(&format!("/image \"{}\"", text_path.display()));
        assert!(app
            .rows
            .iter()
            .any(|row| row.text.contains("not a supported image")));
        fs::remove_dir_all(text_path.parent().unwrap()).ok();
    }

    #[test]
    fn image_rpc_error_is_visible_and_does_not_stage_chip() {
        let path = temp_png("bad.png");
        let (mut app, _reader) = app_with_pair();
        app.run_command_line(&format!("/image \"{}\"", path.display()));
        let id = *app.attachment_uploads.keys().next().unwrap();
        app.handle_rpc_response(json!({
            "jsonrpc": "2.0", "id": id,
            "error": {"code": -32601, "message": "method not found: attachment.put"}
        }));
        assert!(app.pending_attachments.is_empty());
        assert!(app
            .rows
            .iter()
            .any(|row| row.text.contains("image upload failed")));
        assert!(app
            .rows
            .iter()
            .any(|row| row.text.contains("predate image attachments")));
        fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn image_clear_and_remove_manage_chips() {
        let (mut app, _reader) = app_with_pair();
        app.pending_attachments.push(chip("att_1", "a.png"));
        app.pending_attachments.push(chip("att_2", "b.png"));

        app.run_command_line("/image remove 1");
        assert_eq!(app.pending_attachments.len(), 1);
        assert_eq!(app.pending_attachments[0].name, "b.png");

        app.run_command_line("/image remove 9");
        assert_eq!(app.pending_attachments.len(), 1);
        assert!(app
            .rows
            .iter()
            .any(|row| row.text.contains("does not exist")));

        app.run_command_line("/image clear");
        assert!(app.pending_attachments.is_empty());
        assert!(app.rows.iter().any(|row| row.text.contains("cleared 1")));
    }

    #[test]
    fn image_is_offered_in_slash_palette_and_first_for_empty_prefix() {
        let (mut app, _reader) = app_with_pair();
        app.input = "/imag".to_string();
        assert!(app
            .slash_command_matches()
            .iter()
            .any(|command| command.get("name").and_then(Value::as_str) == Some("image")));

        app.input = "/".to_string();
        let matches = app.slash_command_matches();
        assert_eq!(
            matches
                .first()
                .and_then(|command| command.get("name").and_then(Value::as_str)),
            Some("image")
        );
    }

    #[test]
    fn image_usage_line_on_empty_args() {
        let (mut app, _reader) = app_with_pair();
        app.run_command_line("/image");
        assert!(app
            .rows
            .iter()
            .any(|row| row.text.contains("usage: /image")));
    }

    #[test]
    fn submit_with_chips_sends_refs_empty_text_and_clears_on_ack() {
        let (mut app, mut reader) = app_with_pair();
        app.pending_attachments.push(chip("att_1", "photo.png"));
        app.input = String::new();
        app.submit_input();

        let frame = read_frame(&mut reader);
        assert_eq!(frame["method"], "turn.submit");
        assert_eq!(frame["params"]["text"], "");
        assert_eq!(frame["params"]["attachments"], json!([{"id": "att_1"}]));
        assert!(app.input.is_empty());

        let id = *app.pending_turn_sends.keys().next().unwrap();
        app.handle_rpc_response(json!({"jsonrpc": "2.0", "id": id, "result": {"inputId": "in_1"}}));
        assert!(app.pending_attachments.is_empty());
    }

    #[test]
    fn submit_with_chips_keeps_them_when_rpc_errors_for_retry() {
        let (mut app, mut reader) = app_with_pair();
        app.pending_attachments.push(chip("att_1", "photo.png"));
        app.submit_input();
        let frame = read_frame(&mut reader);
        assert_eq!(frame["params"]["attachments"][0]["id"], "att_1");

        let id = *app.pending_turn_sends.keys().next().unwrap();
        app.handle_rpc_response(json!({
            "jsonrpc": "2.0", "id": id,
            "error": {"code": -32000, "message": "unknown attachment"}
        }));
        assert_eq!(app.pending_attachments.len(), 1);
        assert!(app
            .rows
            .iter()
            .any(|row| row.text.contains("send failed: unknown attachment")));
    }

    #[test]
    fn empty_submit_without_chips_is_blocked() {
        let (mut app, _reader) = app_with_pair();
        app.submit_input();
        // No frame was written: no pending send is tracked.
        assert!(app.pending_turn_sends.is_empty());
    }

    #[test]
    fn attachments_clear_on_session_change() {
        let (mut app, _reader) = app_with_pair();
        app.pending_attachments.push(chip("att_1", "a.png"));
        app.apply_attach(json!({"sessionId": "a-new-session"}));
        assert!(app.pending_attachments.is_empty());
        assert_eq!(app.session_id, "a-new-session");
    }

    #[test]
    fn same_session_reattach_keeps_completed_chips_but_drops_uploads() {
        let (mut app, _reader) = app_with_pair();
        app.pending_attachments.push(chip("att_1", "a.png"));
        app.attachment_uploads.insert(
            999,
            AttachmentUpload {
                name: "b.png".into(),
                size: 1,
            },
        );
        app.apply_reattach(json!({"sessionId": "sess-img"}));
        assert_eq!(app.pending_attachments.len(), 1);
        assert!(app.attachment_uploads.is_empty());
    }
}

#[cfg(test)]
mod allow_all_parity_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recognizes_exact_allow_all_command() {
        assert!(App::is_allow_all_command("/approval allow-all"));
        assert!(App::is_allow_all_command("approval allow-all"));
        assert!(App::is_allow_all_command("  /approval   allow-all  "));
        assert!(!App::is_allow_all_command("/approval ask"));
        assert!(!App::is_allow_all_command("/approval allow-all extra"));
        assert!(!App::is_allow_all_command("/approval"));
    }

    #[test]
    fn guard_reason_extracted_from_event() {
        let event = json!({ "guard": { "kind": "critical-removal", "reason": "rm targets a critical path" } });
        assert_eq!(
            guard_reason_from(&event).as_deref(),
            Some("rm targets a critical path")
        );
        assert_eq!(guard_reason_from(&json!({ "name": "shell" })), None);
    }

    #[test]
    fn sandboxed_choice_applies_both_isolation_axes() {
        assert_eq!(
            App::allow_all_confirm_commands(true),
            vec![
                "/approval allow-all",
                "/approval sandbox on",
                "/approval fs workspace"
            ]
        );
        assert_eq!(
            App::allow_all_confirm_commands(false),
            vec!["/approval allow-all"]
        );
        assert_eq!(ALLOW_ALL_CHOICES.len(), 2);
    }
}

#[cfg(test)]
mod model_display_tests {
    use super::display_model;

    #[test]
    fn formats_provider_qualified_key_with_raw_id() {
        assert_eq!(display_model("codex/demo-1.2", None), "[codex] demo-1.2");
        assert_eq!(
            display_model("relay/org/Model.V2", None),
            "[relay] org/Model.V2"
        );
    }

    #[test]
    fn uses_separate_provider_field_for_raw_ids() {
        assert_eq!(
            display_model("org/Model.V2", Some("relay")),
            "[relay] org/Model.V2"
        );
        assert_eq!(display_model("beta", Some("beta")), "[beta] beta");
        assert_eq!(display_model("beta", None), "beta");
    }
}

#[cfg(test)]
mod compact_progress_tests {
    use super::*;

    fn test_app() -> App {
        let (writer, _reader) = crate::transport::test_pair().expect("unix socket pair");
        App::new("/tmp".to_string(), writer, json!({}))
    }

    fn notify(app: &mut App, progress: Value) {
        app.handle_server_message(json!({
            "method": "session.compact",
            "params": {"sessionId": "s1", "turnId": "t1", "progress": progress}
        }));
    }

    #[test]
    fn start_and_summarizing_update_live_strip_with_observable_tokens() {
        let mut app = test_app();
        notify(
            &mut app,
            json!({"phase": "start", "text": "starting", "sourceTokens": 12_000}),
        );
        let state = app.compact.as_ref().expect("strip active");
        assert_eq!(state.phase, "start");
        assert_eq!(state.source_tokens, Some(12_000));
        assert!(state.active());

        notify(
            &mut app,
            json!({"phase": "summarizing", "text": "working", "sourceTokens": 12_000, "outputTokens": 300}),
        );
        let state = app.compact.as_ref().expect("strip still active");
        assert_eq!(state.output_tokens, Some(300));
        // Later updates without sourceTokens keep the earlier value.
        notify(
            &mut app,
            json!({"phase": "summarizing", "text": "working", "outputTokens": 600}),
        );
        let state = app.compact.as_ref().unwrap();
        assert_eq!(state.output_tokens, Some(600));
        assert_eq!(state.source_tokens, Some(12_000));
    }

    #[test]
    fn done_clears_strip_and_pushes_visible_success_row() {
        let mut app = test_app();
        notify(&mut app, json!({"phase": "start", "text": "starting"}));
        notify(
            &mut app,
            json!({"phase": "done", "text": "compacted through event #16"}),
        );
        assert!(app.compact.is_none());
        let last = app.rows.last().expect("result row");
        assert!(last.text.contains("Compaction complete"));
        assert!(last.text.contains("event #16"));
        assert_eq!(last.tone, Tone::Ok);
    }

    #[test]
    fn failed_clears_strip_and_pushes_error_row_without_touching_running_state() {
        let mut app = test_app();
        app.running = true;
        notify(&mut app, json!({"phase": "start", "text": "starting"}));
        notify(
            &mut app,
            json!({"phase": "failed", "text": "model returned an empty summary"}),
        );
        assert!(app.compact.is_none());
        let last = app.rows.last().expect("failure row");
        assert!(last.text.contains("Compaction failed"));
        assert!(last.text.contains("empty summary"));
        assert_eq!(last.tone, Tone::Error);
        // The turn's running flag is owned by turn events, not compaction progress.
        assert!(app.running);
    }

    #[test]
    fn skipped_pushes_dim_row_and_clears_strip() {
        let mut app = test_app();
        notify(&mut app, json!({"phase": "start", "text": "starting"}));
        notify(
            &mut app,
            json!({"phase": "skipped", "text": "nothing old enough"}),
        );
        assert!(app.compact.is_none());
        assert_eq!(app.rows.last().unwrap().tone, Tone::Dim);
    }

    #[test]
    fn attach_clears_stale_compact_strip() {
        let mut app = test_app();
        notify(&mut app, json!({"phase": "summarizing", "text": "working"}));
        assert!(app.compact.is_some());
        app.apply_attach(json!({"sessionId": "s1"}));
        assert!(app.compact.is_none());
    }
}

#[cfg(test)]
mod tasks_tests {
    use super::*;

    fn test_app() -> App {
        let (writer, _reader) = crate::transport::test_pair().expect("socket pair");
        App::new("/tmp".to_string(), writer, json!({}))
    }

    fn task_snapshot() -> Value {
        json!({
            "sessionId": "root",
            "snapshot": {
                "backgroundTasks": [
                    {
                        "id": "bg-1",
                        "name": "scout",
                        "parentSessionId": "root",
                        "childSessionId": "child-1",
                        "status": "running",
                        "startedAt": 1_000,
                        "finishedAt": null,
                        "hasResult": false
                    },
                    {
                        "id": "bg-2",
                        "name": "writer",
                        "parentSessionId": "root",
                        "childSessionId": "child-2",
                        "status": "completed",
                        "startedAt": 2_000,
                        "finishedAt": 5_000,
                        "hasResult": true
                    }
                ]
            }
        })
    }

    #[test]
    fn tasks_command_is_not_a_client_entrypoint() {
        let mut app = test_app();
        app.run_command_line("/tasks");
        assert!(app.agent_history.is_none());
        assert!(!app
            .slash_command_matches()
            .iter()
            .any(|command| command.get("name").and_then(Value::as_str) == Some("tasks")));
    }

    #[test]
    fn main_detail_shows_tasks_spawned_by_root() {
        let mut app = test_app();
        app.apply_attach(task_snapshot());

        let tasks = app.detail_tasks("root");
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0].id, "bg-1");

        app.agent_detail_focus = true;
        app.move_detail_task(1, "root");
        assert_eq!(app.agent_detail_task, 1);
        app.open_selected_detail_task("root");
        assert_eq!(
            app.agent_history.as_ref().expect("child history").id,
            "child-2"
        );
    }

    #[test]
    fn agent_detail_includes_its_own_background_run() {
        let mut app = test_app();
        app.apply_attach(task_snapshot());
        let tasks = app.detail_tasks("child-1");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, "bg-1");
    }

    #[test]
    fn agent_panel_stays_hidden_for_main_tasks_without_agents() {
        let mut app = test_app();
        app.session_id = "root".to_string();
        assert!(!app.has_agent_panel());
        assert!(app.main_running_tasks().is_empty());

        app.process_tasks.push(ProcessTask {
            id: "shell:bg1".to_string(),
            command: "sleep 30".to_string(),
            status: "running".to_string(),
            exit_code: None,
            started_at: 1,
            finished_at: None,
            pid: None,
            log_path: None,
            orphaned: false,
        });
        app.background_tasks.push(BackgroundTask {
            id: "bg-main".to_string(),
            name: "scout".to_string(),
            parent_session_id: "root".to_string(),
            child_session_id: "child-main".to_string(),
            status: BackgroundTaskStatus::Running,
            started_at: 2,
            finished_at: None,
            has_result: false,
        });
        app.background_tasks.push(BackgroundTask {
            id: "bg-nested".to_string(),
            name: "nested".to_string(),
            parent_session_id: "child-1".to_string(),
            child_session_id: "child-nested".to_string(),
            status: BackgroundTaskStatus::Running,
            started_at: 3,
            finished_at: None,
            has_result: false,
        });

        assert!(!app.has_agent_panel());
        let main_tasks = app.main_running_tasks();
        assert_eq!(main_tasks.len(), 2);
        assert!(main_tasks.iter().any(|row| row.id() == "shell:bg1"));
        assert!(main_tasks.iter().any(|row| row.id() == "bg-main"));
        assert!(!main_tasks.iter().any(|row| row.id() == "bg-nested"));

        app.process_tasks[0].status = "completed".to_string();
        app.process_tasks[0].finished_at = Some(2);
        app.background_tasks[0].status = BackgroundTaskStatus::Completed;
        assert!(!app.has_agent_panel());
        assert!(app.main_running_tasks().is_empty());
    }

    #[test]
    fn task_view_filters_finished_tasks() {
        let mut app = test_app();
        app.session_id = "root".to_string();
        app.process_tasks = vec![
            ProcessTask {
                id: "shell:running".to_string(),
                command: "sleep 30".to_string(),
                status: "running".to_string(),
                exit_code: None,
                started_at: 1,
                finished_at: None,
                pid: None,
                log_path: None,
                orphaned: false,
            },
            ProcessTask {
                id: "shell:done".to_string(),
                command: "echo done".to_string(),
                status: "completed".to_string(),
                exit_code: Some(0),
                started_at: 2,
                finished_at: Some(3),
                pid: None,
                log_path: None,
                orphaned: false,
            },
        ];

        let entries = app.task_view_entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].row.id(), "shell:running");
        assert!(app.has_running_tasks());

        app.process_tasks[0].status = "completed".to_string();
        assert!(!app.has_running_tasks());
    }

    #[test]
    fn detail_rows_merge_agent_and_process_tasks() {
        let mut app = test_app();
        app.session_id = "root".to_string();
        app.apply_attach(task_snapshot());
        app.process_tasks = vec![ProcessTask {
            id: "shell:bg1".to_string(),
            command: "pnpm test".to_string(),
            status: "running".to_string(),
            exit_code: None,
            started_at: 500,
            finished_at: None,
            pid: None,
            log_path: None,
            orphaned: false,
        }];

        let rows = app.detail_rows("root");
        assert_eq!(rows.len(), 3);
        assert!(matches!(rows[0], DetailTaskRow::Process(_)));
        assert!(matches!(rows[1], DetailTaskRow::Agent(_)));
        assert!(matches!(rows[2], DetailTaskRow::Agent(_)));

        app.agent_detail_task = 0;
        app.kill_selected_detail_task("root");
    }

    #[test]
    fn agent_panel_tabs_cycle_between_subagents_and_collaborators() {
        let mut app = test_app();
        assert_eq!(app.agent_panel_tab, "subagents");
        app.switch_agent_tab(1);
        assert_eq!(app.agent_panel_tab, "agents");
        app.switch_agent_tab(1);
        assert_eq!(app.agent_panel_tab, "subagents");
    }

    #[test]
    fn snapshot_background_tasks_parse_into_state() {
        let mut app = test_app();
        app.apply_attach(task_snapshot());

        assert_eq!(app.background_tasks.len(), 2);
        let running = &app.background_tasks[0];
        assert_eq!(running.id, "bg-1");
        assert_eq!(running.name, "scout");
        assert_eq!(running.parent_session_id, "root");
        assert_eq!(running.child_session_id, "child-1");
        assert_eq!(running.status, BackgroundTaskStatus::Running);
        assert_eq!(running.started_at, 1_000);
        assert_eq!(running.finished_at, None);
        assert!(!running.has_result);

        let done = &app.background_tasks[1];
        assert_eq!(done.status, BackgroundTaskStatus::Completed);
        assert_eq!(done.finished_at, Some(5_000));
        assert!(done.has_result);
    }

    #[test]
    fn attach_without_background_tasks_clears_stale_rows() {
        let mut app = test_app();
        app.apply_attach(task_snapshot());
        assert_eq!(app.background_tasks.len(), 2);

        app.apply_attach(json!({ "sessionId": "root", "snapshot": {} }));
        assert!(app.background_tasks.is_empty());
        assert_eq!(app.agent_detail_task, 0);
    }

    #[test]
    fn background_task_event_adds_and_upserts_lifecycle() {
        let mut app = test_app();
        app.session_id = "root".to_string();

        app.apply_event(&json!({
            "seq": 1,
            "type": "background/task",
            "taskId": "bg-7",
            "childSessionId": "child-7",
            "agentName": "runner",
            "status": "running",
            "startedAt": 10_000,
            "finishedAt": null
        }));
        assert_eq!(app.background_tasks.len(), 1);
        assert_eq!(app.background_tasks[0].parent_session_id, "root");

        app.apply_event(&json!({
            "seq": 2,
            "type": "background/task",
            "taskId": "bg-7",
            "childSessionId": "child-7",
            "agentName": "runner",
            "status": "failed",
            "startedAt": 10_000,
            "finishedAt": 14_000,
            "error": "boom"
        }));
        assert_eq!(app.background_tasks.len(), 1);
        let task = &app.background_tasks[0];
        assert_eq!(task.status, BackgroundTaskStatus::Failed);
        assert_eq!(task.finished_at, Some(14_000));
        assert!(task.has_result);
    }

    #[test]
    fn age_label_compacts_by_unit() {
        assert_eq!(format_task_age(0), "now");
        assert_eq!(format_task_age(999), "now");
        assert_eq!(format_task_age(12_000), "12s");
        assert_eq!(format_task_age(75_000), "1m");
        assert_eq!(format_task_age(59 * 60_000), "59m");
        assert_eq!(format_task_age(3_600_000), "1h");
        assert_eq!(format_task_age(5_400_000), "1h");
        assert_eq!(format_task_age(25 * 3_600_000), "1d");
    }

    #[test]
    fn elapsed_uses_finished_time_for_terminal_tasks() {
        let running = BackgroundTask {
            id: "bg-1".into(),
            name: "a".into(),
            parent_session_id: "root".into(),
            child_session_id: "c1".into(),
            status: BackgroundTaskStatus::Running,
            started_at: 1_000,
            finished_at: None,
            has_result: false,
        };
        assert_eq!(running.elapsed_ms(42_000), 41_000);

        let done = BackgroundTask {
            finished_at: Some(9_000),
            ..running.clone()
        };
        assert_eq!(done.elapsed_ms(100_000), 8_000);
    }
}

#[cfg(test)]
mod menu_live_tests {
    use super::*;
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct SharedWriter(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("writer lock").write(buf)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn app_with_writer() -> (App, SharedWriter) {
        let writer = SharedWriter::default();
        let app = App::new("/tmp".to_string(), writer.clone(), json!({}));
        (app, writer)
    }

    #[test]
    fn menu_form_validates_and_submits_context_and_ratio() {
        let (mut app, writer) = app_with_writer();
        app.context_limit = Some(200_000);
        app.command_menu = Some(json!({
            "items": [{ "label": "Form", "command": "tui:form p/m1 high" }]
        }));
        app.menu_index = 0;
        app.run_selected_menu_item();
        let form = app.menu_form.as_ref().expect("panel form");
        assert_eq!(form.model, "p/m1");
        assert_eq!(form.effort, "high");
        assert_eq!(form.context_window, "200k");
        assert_eq!(form.ratio, "0.85");
        let form = app.menu_form.as_mut().expect("form");
        form.context_window = "1M".to_string();
        form.ratio = "0.6".to_string();
        app.submit_menu_form();

        let bytes = writer.0.lock().expect("writer");
        let frames: Vec<Value> = bytes
            .trim_ascii()
            .split(|b| *b == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["params"]["args"], "p/m1 high 1000000");
        assert_eq!(frames[1]["params"]["name"], "compaction-ratio");
        assert_eq!(frames[1]["params"]["args"], "0.6");
    }

    #[test]
    fn parses_provider_from_active_tab_command() {
        assert_eq!(
            App::parse_menu_provider("model #alpha"),
            Some("alpha".to_string())
        );
        assert_eq!(
            App::parse_menu_provider("  model #beta  "),
            Some("beta".to_string())
        );
        assert_eq!(
            App::parse_menu_provider("model # alpha"),
            Some("alpha".to_string())
        );
        assert_eq!(App::parse_menu_provider("model #"), None);
        assert_eq!(App::parse_menu_provider("model reload alpha"), None);
        assert_eq!(App::model_reload_command("alpha"), "model reload alpha");
        assert_eq!(App::model_reload_command("  alpha  "), "model reload alpha");
    }

    #[test]
    fn reads_live_poll_interval_with_default() {
        assert_eq!(
            App::menu_poll_interval_ms(&json!({"live": {"pollMs": 250}})),
            250
        );
        assert_eq!(App::menu_poll_interval_ms(&json!({"live": {}})), 1_000);
        assert_eq!(App::menu_poll_interval_ms(&json!({})), 1_000);
    }

    #[test]
    fn reload_active_menu_provider_sends_model_reload_args() {
        let (mut app, writer) = app_with_writer();
        app.session_id = "session-1".to_string();
        app.command_menu = Some(json!({
            "tabs": [{"label": "Alpha", "command": "model #alpha", "active": true}]
        }));

        app.reload_active_menu_provider();

        assert_eq!(app.pending_commands.len(), 1);
        assert!(app.menu_poll_request_ids.is_empty());
        let frames = writer.0.lock().expect("writer lock");
        let frame: Value = serde_json::from_slice(frames.trim_ascii()).expect("rpc frame");
        assert_eq!(frame["method"], "command.run");
        assert_eq!(frame["params"]["name"], "model");
        assert_eq!(frame["params"]["args"], "reload alpha");
    }

    #[test]
    fn reload_without_provider_is_a_noop() {
        let (mut app, writer) = app_with_writer();
        app.session_id = "session-1".to_string();
        app.command_menu = Some(json!({
            "tabs": [{"label": "Alpha", "command": "plain command", "active": true}]
        }));

        app.reload_active_menu_provider();

        assert!(app.pending_commands.is_empty());
        assert!(writer.0.lock().expect("writer lock").is_empty());
    }

    #[test]
    fn reload_and_poll_fall_back_to_reload_row_without_tabs() {
        let (mut app, writer) = app_with_writer();
        app.session_id = "session-1".to_string();
        app.command_menu = Some(json!({
            "live": {"pollMs": 500},
            "items": [
                {"label": "[p] m1", "command": "model p/m1"},
                {"label": "↻ Reload p", "command": "model reload p"}
            ]
        }));

        // The active tab command is derived as `model #p` for polling.
        assert_eq!(app.active_menu_tab_command().as_deref(), Some("model #p"));

        app.reload_active_menu_provider();
        let frames = writer.0.lock().expect("writer lock");
        let frame: Value = serde_json::from_slice(frames.trim_ascii()).expect("rpc frame");
        assert_eq!(frame["params"]["args"], "reload p");
    }

    #[test]
    fn poll_due_respects_deadline_and_pending_commands() {
        let mut app = App::new("/tmp".to_string(), Vec::new(), json!({}));
        app.command_menu = Some(json!({"live": {"pollMs": 1000}}));
        app.menu_live_deadline = Some(Instant::now() + Duration::from_secs(10));
        assert!(!app.poll_due_live_menu(Instant::now()));
        assert!(app.pending_commands.is_empty());

        app.menu_live_deadline = Some(Instant::now() - Duration::from_secs(1));
        app.pending_commands.insert(999);
        let deadline = app.menu_live_deadline;
        assert!(!app.poll_due_live_menu(Instant::now()));
        assert_eq!(app.menu_live_deadline, deadline);
    }

    #[test]
    fn poll_response_preserves_filter_and_clamps_selection() {
        let mut app = App::new("/tmp".to_string(), Vec::new(), json!({}));
        app.session_id = "session-1".to_string();
        app.command_menu = Some(json!({
            "live": {"pollMs": 1000},
            "tabs": [{"command": "model #alpha", "active": true}],
            "items": [{"label": "alpha one"}]
        }));
        app.menu_filter = "alp".to_string();
        app.menu_index = 5;
        app.menu_live_deadline = Some(Instant::now() - Duration::from_secs(1));

        assert!(app.poll_due_live_menu(Instant::now()));
        let poll_id = *app
            .menu_poll_request_ids
            .iter()
            .next()
            .expect("poll request tagged");

        app.handle_server_message(json!({
            "id": poll_id,
            "result": {"actions": [{
                "type": "menu",
                "menu": {
                    "live": {"pollMs": 250},
                    "tabs": [{"command": "model #alpha", "active": true}],
                    "items": [
                        {"label": "alpha new"},
                        {"label": "alpha other"}
                    ]
                }
            }]}
        }));

        assert_eq!(app.menu_filter, "alp");
        assert_eq!(app.menu_index, 1);
        assert_eq!(app.menu_poll_ms, 250);
        assert!(app.menu_live_deadline.is_some());
        assert!(!app.menu_poll_request_ids.contains(&poll_id));
    }

    #[test]
    fn stale_poll_response_does_not_reopen_closed_menu() {
        let mut app = App::new("/tmp".to_string(), Vec::new(), json!({}));
        app.session_id = "session-1".to_string();
        app.command_menu = Some(json!({
            "live": {"pollMs": 1000},
            "tabs": [{"command": "model #alpha", "active": true}],
            "items": [{"label": "alpha one"}]
        }));
        app.menu_live_deadline = Some(Instant::now() - Duration::from_secs(1));
        assert!(app.poll_due_live_menu(Instant::now()));
        let poll_id = *app.menu_poll_request_ids.iter().next().unwrap();

        app.close_command_menu();
        app.handle_server_message(json!({
            "id": poll_id,
            "result": {"actions": [{"type": "menu", "menu": {"items": []}}]}
        }));

        assert!(app.command_menu.is_none());
    }

    #[test]
    fn user_menu_action_resets_filter_and_selection() {
        let mut app = App::new("/tmp".to_string(), Vec::new(), json!({}));
        app.menu_filter = "alp".to_string();
        app.menu_index = 4;

        app.perform_client_action(&json!({
            "type": "menu",
            "menu": {"items": [{"label": "new"}]}
        }));

        assert!(app.menu_filter.is_empty());
        assert_eq!(app.menu_index, 0);
        assert!(app.menu_live_deadline.is_none());
    }
}
