//! Full-screen first-run model setup wizard.
//!
//! The wizard runs before the main Ratatui terminal owns stdout. It uses only
//! crossterm/ratatui primitives already in the dependency tree and talks to the
//! setup-mode daemon through the same newline JSON-RPC request helper as the
//! rest of the bootstrap.

use std::io::{self, BufRead, Write};

use ratatui::crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::crossterm::execute;
use ratatui::crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use ratatui::layout::Margin;
use ratatui::prelude::*;
use ratatui::widgets::{Block, Borders, Paragraph};
use serde_json::{json, Value};

use crate::rpc;

pub type SetupResult<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provider {
    DeepSeek,
    OpenAi,
    Custom,
}

impl Provider {
    fn label(self) -> &'static str {
        match self {
            Self::DeepSeek => "DeepSeek",
            Self::OpenAi => "OpenAI",
            Self::Custom => "Custom",
        }
    }

    fn wire(self) -> &'static str {
        match self {
            Self::DeepSeek => "deepseek",
            Self::OpenAi => "openai",
            Self::Custom => "custom",
        }
    }

    fn from_wire(value: &str) -> Self {
        match value {
            "openai" => Self::OpenAi,
            "custom" => Self::Custom,
            _ => Self::DeepSeek,
        }
    }

    fn offset(self, delta: i32) -> Self {
        let index = match self {
            Self::DeepSeek => 0,
            Self::OpenAi => 1,
            Self::Custom => 2,
        };
        let next = (index + delta).rem_euclid(3) as usize;
        [Self::DeepSeek, Self::OpenAi, Self::Custom][next]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigKind {
    Model,
    Provider,
}

impl ConfigKind {
    fn label(self) -> &'static str {
        match self {
            Self::Model => "Model entry",
            Self::Provider => "Provider endpoint",
        }
    }

    fn wire(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Provider => "provider",
        }
    }

    fn from_wire(value: &str) -> Self {
        if value == "provider" {
            Self::Provider
        } else {
            Self::Model
        }
    }

    fn offset(self, delta: i32) -> Self {
        let index = match self {
            Self::Model => 0,
            Self::Provider => 1,
        };
        let next = (index + delta).rem_euclid(2) as usize;
        [Self::Model, Self::Provider][next]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialMode {
    Inline,
    Env,
}

impl CredentialMode {
    fn wire(self) -> &'static str {
        match self {
            Self::Inline => "inline",
            Self::Env => "env",
        }
    }

    fn from_wire(value: &str) -> Self {
        if value == "env" {
            Self::Env
        } else {
            Self::Inline
        }
    }

    fn toggle(self) -> Self {
        match self {
            Self::Inline => Self::Env,
            Self::Env => Self::Inline,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Focus {
    Kind,
    Provider,
    BaseUrl,
    Model,
    Credential,
    Secret,
    Test,
    Save,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    None,
    Test,
    Save,
    Cancel,
}

#[derive(Debug, Clone)]
pub struct SetupState {
    pub kind: ConfigKind,
    pub provider: Provider,
    pub base_url: String,
    pub model: String,
    pub credential: CredentialMode,
    pub secret: String,
    pub env_name: String,
    pub(crate) focus: Focus,
    pub cursor: usize,
    pub error: Option<String>,
    pub notice: Option<String>,
    pub busy: bool,
    pub saved: bool,
    pub existing_inline_key: bool,
    pub existing_env_key: bool,
    pub settings_path: String,
}

impl SetupState {
    fn new() -> Self {
        Self {
            kind: ConfigKind::Model,
            provider: Provider::DeepSeek,
            base_url: "https://api.deepseek.com".to_string(),
            model: "deepseek-flash".to_string(),
            credential: CredentialMode::Inline,
            secret: String::new(),
            env_name: "DEEPSEEK_API_KEY".to_string(),
            focus: Focus::Kind,
            cursor: 0,
            error: None,
            notice: None,
            busy: false,
            saved: false,
            existing_inline_key: false,
            existing_env_key: false,
            settings_path: String::new(),
        }
    }

    pub fn from_status(status: Value) -> Self {
        let draft = status.get("draft").cloned().unwrap_or_else(|| json!({}));
        let provider = Provider::from_wire(
            draft
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("deepseek"),
        );
        let credential = CredentialMode::from_wire(
            draft
                .get("credentialMode")
                .and_then(Value::as_str)
                .unwrap_or("inline"),
        );
        let base_url = draft
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let model = draft
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let env_name = draft
            .get("apiKeyEnv")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mut state = Self::new();
        state.provider = provider;
        state.kind = ConfigKind::from_wire(
            draft.get("kind").and_then(Value::as_str).unwrap_or("model"),
        );
        state.credential = credential;
        state.base_url = base_url;
        state.model = model;
        state.env_name = if env_name.is_empty() {
            default_env_name(provider).to_string()
        } else {
            env_name
        };
        state.existing_inline_key = status
            .get("hasInlineKey")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        state.existing_env_key = status
            .get("hasApiKeyEnv")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        state.settings_path = status
            .get("settingsPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        state.error = status
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string);
        state.cursor = state.base_url.chars().count();
        state
    }

    fn set_provider(&mut self, provider: Provider) {
        self.provider = provider;
        match provider {
            Provider::DeepSeek => {
                self.base_url = "https://api.deepseek.com".to_string();
                self.model = "deepseek-flash".to_string();
                self.env_name = "DEEPSEEK_API_KEY".to_string();
            }
            Provider::OpenAi => {
                self.base_url = "https://api.openai.com/v1".to_string();
                self.model = "gpt-4o-mini".to_string();
                self.env_name = "OPENAI_API_KEY".to_string();
            }
            Provider::Custom => {}
        }
        self.sync_cursor();
    }

    fn cycle_provider(&mut self, delta: i32) {
        let provider = self.provider.offset(delta);
        self.set_provider(provider);
    }

    fn cycle_kind(&mut self, delta: i32) {
        self.kind = self.kind.offset(delta);
    }

    fn toggle_credential(&mut self) {
        self.credential = self.credential.toggle();
        if self.credential == CredentialMode::Env && self.env_name.trim().is_empty() {
            self.env_name = default_env_name(self.provider).to_string();
        }
        self.sync_cursor();
    }

    fn focus_next(&mut self) {
        self.focus = match self.focus {
            Focus::Kind => Focus::Provider,
            Focus::Provider => Focus::BaseUrl,
            Focus::BaseUrl => Focus::Model,
            Focus::Model => Focus::Credential,
            Focus::Credential => Focus::Secret,
            Focus::Secret => Focus::Test,
            Focus::Test => Focus::Save,
            Focus::Save => Focus::Kind,
        };
        self.sync_cursor();
    }

    fn focus_previous(&mut self) {
        self.focus = match self.focus {
            Focus::Kind => Focus::Save,
            Focus::Provider => Focus::Kind,
            Focus::BaseUrl => Focus::Provider,
            Focus::Model => Focus::BaseUrl,
            Focus::Credential => Focus::Model,
            Focus::Secret => Focus::Credential,
            Focus::Test => Focus::Secret,
            Focus::Save => Focus::Test,
        };
        self.sync_cursor();
    }

    fn active_text_mut(&mut self) -> Option<&mut String> {
        match self.focus {
            Focus::BaseUrl => Some(&mut self.base_url),
            Focus::Model => Some(&mut self.model),
            Focus::Secret => Some(if self.credential == CredentialMode::Env {
                &mut self.env_name
            } else {
                &mut self.secret
            }),
            _ => None,
        }
    }

    fn active_text(&self) -> Option<&str> {
        match self.focus {
            Focus::BaseUrl => Some(self.base_url.as_str()),
            Focus::Model => Some(self.model.as_str()),
            Focus::Secret => Some(if self.credential == CredentialMode::Env {
                self.env_name.as_str()
            } else {
                self.secret.as_str()
            }),
            _ => None,
        }
    }

    fn sync_cursor(&mut self) {
        self.cursor = self
            .active_text()
            .map(|text| text.chars().count())
            .unwrap_or(0);
    }

    fn insert_char(&mut self, ch: char) {
        let cursor = self.cursor;
        let Some(text) = self.active_text_mut() else {
            return;
        };
        let mut chars: Vec<char> = text.chars().collect();
        let position = cursor.min(chars.len());
        chars.insert(position, ch);
        *text = chars.into_iter().collect();
        self.cursor = position + 1;
    }

    fn backspace(&mut self) {
        let cursor = self.cursor;
        let Some(text) = self.active_text_mut() else {
            return;
        };
        if cursor == 0 {
            return;
        }
        let mut chars: Vec<char> = text.chars().collect();
        let position = cursor.min(chars.len());
        if position > 0 {
            chars.remove(position - 1);
            *text = chars.into_iter().collect();
            self.cursor = position - 1;
        }
    }

    fn delete(&mut self) {
        let cursor = self.cursor;
        let Some(text) = self.active_text_mut() else {
            return;
        };
        let mut chars: Vec<char> = text.chars().collect();
        let position = cursor.min(chars.len());
        if position < chars.len() {
            chars.remove(position);
            *text = chars.into_iter().collect();
        }
    }

    fn handle_key(&mut self, key: KeyEvent) -> Action {
        if key.kind == KeyEventKind::Release {
            return Action::None;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL)
            && matches!(key.code, KeyCode::Char('c') | KeyCode::Char('\u{3}'))
        {
            return Action::Cancel;
        }
        match key.code {
            KeyCode::Esc => Action::Cancel,
            KeyCode::Tab => {
                self.focus_next();
                Action::None
            }
            KeyCode::BackTab => {
                self.focus_previous();
                Action::None
            }
            KeyCode::Up => {
                self.focus_previous();
                Action::None
            }
            KeyCode::Down => {
                self.focus_next();
                Action::None
            }
            KeyCode::Left => {
                match self.focus {
                    Focus::Kind => self.cycle_kind(-1),
                    Focus::Provider => self.cycle_provider(-1),
                    Focus::Credential => self.toggle_credential(),
                    _ => {
                        self.cursor = self.cursor.saturating_sub(1);
                    }
                }
                Action::None
            }
            KeyCode::Right => {
                match self.focus {
                    Focus::Kind => self.cycle_kind(1),
                    Focus::Provider => self.cycle_provider(1),
                    Focus::Credential => self.toggle_credential(),
                    _ => {
                        let length = self
                            .active_text()
                            .map(|text| text.chars().count())
                            .unwrap_or(0);
                        self.cursor = (self.cursor + 1).min(length);
                    }
                }
                Action::None
            }
            KeyCode::Home => {
                self.cursor = 0;
                Action::None
            }
            KeyCode::End => {
                self.sync_cursor();
                Action::None
            }
            KeyCode::Backspace => {
                self.backspace();
                Action::None
            }
            KeyCode::Delete => {
                self.delete();
                Action::None
            }
            KeyCode::Enter => match self.focus {
                Focus::Test => Action::Test,
                Focus::Save => Action::Save,
                _ => {
                    self.focus_next();
                    Action::None
                }
            },
            KeyCode::Char(ch)
                if !key.modifiers.contains(KeyModifiers::CONTROL) && !ch.is_control() =>
            {
                self.insert_char(ch);
                Action::None
            }
            _ => Action::None,
        }
    }

    fn draft_json(&self) -> Value {
        json!({
            "kind": self.kind.wire(),
            "provider": self.provider.wire(),
            "baseUrl": self.base_url.trim(),
            "model": self.model.trim(),
            "credentialMode": self.credential.wire(),
            "apiKey": self.secret,
            "apiKeyEnv": self.env_name.trim(),
        })
    }

    fn request_params(&self) -> Value {
        json!({ "draft": self.draft_json() })
    }

    fn secret_display(&self) -> String {
        if self.credential == CredentialMode::Env {
            return self.env_name.clone();
        }
        if !self.secret.is_empty() {
            return "•".repeat(self.secret.chars().count());
        }
        if self.existing_inline_key {
            return "saved key · leave blank to keep it".to_string();
        }
        String::new()
    }
}

fn default_env_name(provider: Provider) -> &'static str {
    match provider {
        Provider::DeepSeek => "DEEPSEEK_API_KEY",
        Provider::OpenAi => "OPENAI_API_KEY",
        Provider::Custom => "CUSTOM_API_KEY",
    }
}

fn clean_rpc_error(message: &str) -> String {
    message
        .split_once("failed: ")
        .map(|(_, detail)| detail.trim().to_string())
        .unwrap_or_else(|| message.to_string())
}

/// Fetch setup status, run the wizard, and return whether save succeeded.
pub fn run_wizard<R: BufRead, W: Write>(reader: &mut R, writer: &mut W) -> SetupResult<bool> {
    let (status, _notifications) = rpc::request(reader, writer, 100, "setup.status", json!({}))?;
    let state = SetupState::from_status(status);
    run_terminal(reader, writer, state)
}

struct SetupTerminalGuard {
    alt_entered: bool,
}

impl Drop for SetupTerminalGuard {
    fn drop(&mut self) {
        let _ = disable_raw_mode();
        if self.alt_entered {
            let mut stdout = io::stdout();
            let _ = execute!(
                stdout,
                LeaveAlternateScreen,
                event::DisableMouseCapture,
                ratatui::crossterm::cursor::Show
            );
        }
    }
}

fn run_terminal<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    mut state: SetupState,
) -> SetupResult<bool> {
    enable_raw_mode()?;
    let mut terminal_guard = SetupTerminalGuard { alt_entered: false };
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen)?;
    terminal_guard.alt_entered = true;
    let backend = ratatui::backend::CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;
    terminal.clear()?;

    run_event_loop(&mut terminal, reader, writer, &mut state)
}

fn run_event_loop<R: BufRead, W: Write>(
    terminal: &mut Terminal<ratatui::backend::CrosstermBackend<io::Stdout>>,
    reader: &mut R,
    writer: &mut W,
    state: &mut SetupState,
) -> SetupResult<bool> {
    let mut next_id = 101_u64;
    loop {
        terminal.draw(|frame| draw(frame, state))?;
        if state.saved {
            return Ok(true);
        }
        let event = event::read()?;
        let Event::Key(key) = event else { continue };
        let action = state.handle_key(key);
        match action {
            Action::Cancel => return Ok(false),
            Action::None => {}
            Action::Test => {
                state.busy = true;
                state.error = None;
                state.notice = Some("Testing connection…".to_string());
                terminal.draw(|frame| draw(frame, state))?;
                let result = rpc::request(
                    reader,
                    writer,
                    next_id,
                    "setup.test",
                    state.request_params(),
                );
                next_id += 1;
                state.busy = false;
                match result {
                    Ok((value, _)) => {
                        state.notice = value
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| Some("Connection OK".to_string()));
                        state.error = None;
                    }
                    Err(error) => {
                        state.error = Some(clean_rpc_error(&error.to_string()));
                        state.notice = None;
                    }
                }
            }
            Action::Save => {
                state.busy = true;
                state.error = None;
                state.notice = Some("Saving settings…".to_string());
                terminal.draw(|frame| draw(frame, state))?;
                let result = rpc::request(
                    reader,
                    writer,
                    next_id,
                    "setup.save",
                    state.request_params(),
                );
                next_id += 1;
                state.busy = false;
                match result {
                    Ok(_) => {
                        state.saved = true;
                        state.notice = Some("Saved. Restarting unAgent…".to_string());
                    }
                    Err(error) => {
                        state.error = Some(clean_rpc_error(&error.to_string()));
                        state.notice = None;
                    }
                }
            }
        }
    }
}

fn centered_rect(area: Rect, width: u16, height: u16) -> Rect {
    let width = width.min(area.width.saturating_sub(2));
    let height = height.min(area.height.saturating_sub(2));
    Rect {
        x: area.x + area.width.saturating_sub(width) / 2,
        y: area.y + area.height.saturating_sub(height) / 2,
        width,
        height,
    }
}

const LABEL_WIDTH: u16 = 14;

fn draw(frame: &mut Frame<'_>, state: &SetupState) {
    let area = frame.area();
    let box_rect = centered_rect(area, 96, 24);
    let block = Block::default()
        .title(" unAgent · first-run model setup ")
        .title_alignment(Alignment::Center)
        .borders(Borders::ALL)
        .border_style(Style::default().fg(Color::Cyan));
    frame.render_widget(block, box_rect);
    let inner = box_rect.inner(Margin {
        horizontal: 2,
        vertical: 1,
    });

    let chunks = Layout::vertical([
        Constraint::Length(2),
        Constraint::Length(2),
        Constraint::Length(2),
        Constraint::Length(2),
        Constraint::Length(2),
        Constraint::Length(2),
        Constraint::Length(2),
        Constraint::Min(2),
        Constraint::Length(1),
        Constraint::Length(2),
    ])
    .split(inner);

    let intro = Paragraph::new(
        "Choose a Model entry ([models.x]) or a Provider endpoint ([providers.x]), then fill the \
         endpoint, model and credentials. The one-token test never prints the key.",
    )
    .wrap(ratatui::widgets::Wrap { trim: true })
    .style(Style::default().fg(Color::Gray));
    frame.render_widget(intro, chunks[0]);

    let kind_spans = |kind: ConfigKind| {
        let selected = state.kind == kind;
        Span::styled(
            format!(" [ {} ] ", kind.label()),
            if selected {
                Style::default().fg(Color::Black).bg(Color::Cyan).bold()
            } else {
                Style::default().fg(Color::DarkGray)
            },
        )
    };
    let kind_line = Line::from(vec![
        Span::styled(
            format!("{:<width$}", "Config as", width = LABEL_WIDTH as usize),
            label_style(state.focus == Focus::Kind),
        ),
        kind_spans(ConfigKind::Model),
        Span::raw(" "),
        kind_spans(ConfigKind::Provider),
    ]);
    frame.render_widget(Paragraph::new(kind_line), chunks[1]);

    let provider_spans = |provider: Provider| {
        let selected = state.provider == provider;
        Span::styled(
            format!(" [ {} ] ", provider.label()),
            if selected {
                Style::default().fg(Color::Black).bg(Color::Cyan).bold()
            } else {
                Style::default().fg(Color::DarkGray)
            },
        )
    };
    let provider_line = Line::from(vec![
        Span::styled(
            format!("{:<width$}", "Preset", width = LABEL_WIDTH as usize),
            label_style(state.focus == Focus::Provider),
        ),
        provider_spans(Provider::DeepSeek),
        Span::raw(" "),
        provider_spans(Provider::OpenAi),
        Span::raw(" "),
        provider_spans(Provider::Custom),
    ]);
    frame.render_widget(Paragraph::new(provider_line), chunks[2]);

    render_text_row(
        frame,
        chunks[3],
        "Base URL",
        &state.base_url,
        state.focus == Focus::BaseUrl,
    );
    render_text_row(
        frame,
        chunks[4],
        "Model",
        &state.model,
        state.focus == Focus::Model,
    );

    let credential_line = Line::from(vec![
        Span::styled(
            format!("{:<width$}", "Credential", width = LABEL_WIDTH as usize),
            label_style(state.focus == Focus::Credential),
        ),
        credential_span(CredentialMode::Inline, "Inline key", state),
        Span::raw(" "),
        credential_span(CredentialMode::Env, "Env variable", state),
    ]);
    frame.render_widget(Paragraph::new(credential_line), chunks[5]);

    let secret_label = if state.credential == CredentialMode::Env {
        "Env var"
    } else {
        "API key"
    };
    render_text_row(
        frame,
        chunks[6],
        secret_label,
        &state.secret_display(),
        state.focus == Focus::Secret,
    );

    let status_text = if state.busy {
        state
            .notice
            .clone()
            .unwrap_or_else(|| "Working…".to_string())
    } else if let Some(error) = &state.error {
        error.clone()
    } else {
        state.notice.clone().unwrap_or_else(|| {
            if state.settings_path.is_empty() {
                String::new()
            } else {
                format!("Settings file: {}", state.settings_path)
            }
        })
    };
    let status_style = if state.error.is_some() && !state.busy {
        Style::default().fg(Color::Red)
    } else if state.busy {
        Style::default().fg(Color::Yellow)
    } else {
        Style::default().fg(Color::Green)
    };
    frame.render_widget(
        Paragraph::new(status_text)
            .wrap(ratatui::widgets::Wrap { trim: true })
            .style(status_style),
        chunks[7],
    );

    let test_label = if state.busy && state.focus == Focus::Test {
        " Testing… "
    } else {
        " Test connection "
    };
    let save_label = if state.busy && state.focus == Focus::Save {
        " Saving… "
    } else {
        " Save & restart "
    };
    let buttons = Line::from(vec![
        Span::styled(test_label, button_style(state.focus == Focus::Test)),
        Span::raw("   "),
        Span::styled(save_label, button_style(state.focus == Focus::Save)),
    ]);
    frame.render_widget(Paragraph::new(buttons), chunks[8]);

    let hints = Paragraph::new(
        "Tab/↑↓ move · ←→ change selection/edit · Enter activate\nEsc or Ctrl-C cancel",
    )
    .style(Style::default().fg(Color::DarkGray));
    frame.render_widget(hints, chunks[9]);

    if let Some((row, cursor)) = cursor_geometry(state) {
        let x = inner.x + LABEL_WIDTH + cursor as u16;
        let y = chunks[row].y;
        if x < area.x + area.width && y < area.y + area.height {
            frame.set_cursor_position((x, y));
        }
    }
}

fn label_style(focused: bool) -> Style {
    if focused {
        Style::default().fg(Color::Cyan).bold()
    } else {
        Style::default().fg(Color::DarkGray)
    }
}

fn credential_span(mode: CredentialMode, label: &str, state: &SetupState) -> Span<'static> {
    let selected = state.credential == mode;
    Span::styled(
        format!(" [ {label} ] "),
        if selected {
            Style::default().fg(Color::Black).bg(Color::Cyan).bold()
        } else {
            Style::default().fg(Color::DarkGray)
        },
    )
}

fn button_style(focused: bool) -> Style {
    if focused {
        Style::default().fg(Color::Black).bg(Color::Cyan).bold()
    } else {
        Style::default().fg(Color::White).bg(Color::DarkGray)
    }
}

fn render_text_row(frame: &mut Frame<'_>, area: Rect, label: &str, value: &str, focused: bool) {
    let line = Line::from(vec![
        Span::styled(
            format!("{label:<width$}", width = LABEL_WIDTH as usize),
            label_style(focused),
        ),
        Span::styled(
            value.to_string(),
            if focused {
                Style::default().fg(Color::White)
            } else {
                Style::default().fg(Color::Gray)
            },
        ),
    ]);
    frame.render_widget(Paragraph::new(line), area);
}

fn cursor_geometry(state: &SetupState) -> Option<(usize, usize)> {
    let row = match state.focus {
        Focus::BaseUrl => 3,
        Focus::Model => 4,
        Focus::Secret => 6,
        _ => return None,
    };
    let cursor = if state.focus == Focus::Secret && state.credential == CredentialMode::Inline {
        // The display is masked; its visible prefix length equals the secret length.
        state.cursor
    } else {
        state.cursor
    };
    Some((row, cursor))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;

    #[test]
    fn status_maps_draft_without_secret() {
        let status = json!({
            "settingsPath": "/tmp/home/settings.toml",
            "hasInlineKey": true,
            "hasApiKeyEnv": false,
            "draft": {
                "provider": "deepseek",
                "baseUrl": "https://api.deepseek.com",
                "model": "deepseek-chat",
                "credentialMode": "inline",
                "apiKey": "",
                "apiKeyEnv": "DEEPSEEK_API_KEY"
            }
        });
        let state = SetupState::from_status(status);
        assert_eq!(state.provider, Provider::DeepSeek);
        assert_eq!(state.model, "deepseek-chat");
        assert!(state.existing_inline_key);
        assert_eq!(state.secret, "");
        assert_eq!(state.settings_path, "/tmp/home/settings.toml");
    }

    #[test]
    fn provider_selection_fills_preset_and_text_editing_moves_cursor() {
        let mut state = SetupState::new();
        state.set_provider(Provider::OpenAi);
        assert_eq!(state.base_url, "https://api.openai.com/v1");
        assert_eq!(state.model, "gpt-4o-mini");
        state.focus = Focus::Model;
        state.sync_cursor();
        state.insert_char('x');
        assert!(state.model.ends_with("x"));
        assert_eq!(state.cursor, state.model.chars().count());
        state.backspace();
        assert_eq!(state.model, "gpt-4o-mini");
    }

    #[test]
    fn down_moves_focus_without_overwriting_custom_draft() {
        let mut state = SetupState::from_status(json!({
            "settingsPath": "/tmp/settings.toml",
            "draft": {
                "provider": "custom",
                "baseUrl": "http://localhost:11434/v1",
                "model": "qwen",
                "credentialMode": "env",
                "apiKeyEnv": "OLLAMA_KEY"
            }
        }));
        state.focus = Focus::Provider;
        let action = state.handle_key(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE));
        assert_eq!(action, Action::None);
        assert_eq!(state.focus, Focus::BaseUrl);
        assert_eq!(state.base_url, "http://localhost:11434/v1");
        assert_eq!(state.model, "qwen");
        assert_eq!(state.env_name, "OLLAMA_KEY");
    }

    #[test]
    fn env_mode_uses_env_name_and_draft_wire_shape() {
        let mut state = SetupState::new();
        state.credential = CredentialMode::Env;
        state.env_name = "MY_KEY".to_string();
        let draft = state.draft_json();
        assert_eq!(draft["credentialMode"], "env");
        assert_eq!(draft["apiKeyEnv"], "MY_KEY");
        assert_eq!(draft["apiKey"], "");
    }

    #[test]
    fn rpc_params_wrap_draft_under_draft_key() {
        let state = SetupState::new();
        let params = state.request_params();
        assert_eq!(params["draft"]["provider"], "deepseek");
        assert_eq!(params["draft"]["model"], "deepseek-flash");
    }

    #[test]
    fn wizard_renders_without_panic() {
        let state = SetupState::from_status(json!({
            "settingsPath": "/tmp/settings.toml",
            "draft": {"provider":"custom","baseUrl":"http://localhost:11434/v1","model":"qwen","credentialMode":"env","apiKeyEnv":"OLLAMA_KEY"}
        }));
        let backend = TestBackend::new(100, 30);
        let mut terminal = Terminal::new(backend).expect("terminal");
        terminal.draw(|frame| draw(frame, &state)).expect("draw");
        let content: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(content.contains("first-run model setup"));
        assert!(content.contains("Config as"));
        assert!(content.contains("Provider endpoint"));
        assert!(content.contains("OLLAMA_KEY"));
    }

    #[test]
    fn kind_toggles_and_wires_into_draft() {
        let mut state = SetupState::new();
        assert_eq!(state.kind, ConfigKind::Model);
        assert_eq!(state.draft_json()["kind"], "model");

        state.cycle_kind(1);
        assert_eq!(state.kind, ConfigKind::Provider);
        assert_eq!(state.draft_json()["kind"], "provider");

        state.kind = ConfigKind::Model;
        state.focus = Focus::Kind;
        let action = state.handle_key(KeyEvent::new(KeyCode::Right, KeyModifiers::NONE));
        assert_eq!(action, Action::None);
        assert_eq!(state.kind, ConfigKind::Provider);

        let action = state.handle_key(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE));
        assert_eq!(action, Action::None);
        assert_eq!(state.focus, Focus::Provider);
    }
}
