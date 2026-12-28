use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::time::Instant;

use serde_json::Value;

use ratatui::prelude::*;
use ratatui::widgets::{Block, Clear, Paragraph};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

use crate::attachments;
use crate::model::{
    App, PendingInput, PendingKind, PlanStatus, PlanStep, Row, RowKind, Tone,
    TranscriptRenderCache, AGENT_PANEL_WINDOW, APPROVAL_CHOICES,
};

const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MENU_WINDOW: usize = 8;
const MENU_MAX_STATUS_LINES: usize = 3;
const COMPOSER_BG: Color = Color::Rgb(30, 41, 59);
const USER_MESSAGE_BG: Color = Color::Rgb(30, 58, 95);
const USER_MESSAGE_FG: Color = Color::Rgb(224, 242, 254);
const RESULT_TEXT_COLOR: Color = Color::Rgb(148, 163, 184);
const RESULT_TEXT_STYLE: Style = Style::new().fg(RESULT_TEXT_COLOR);
const COMPOSER_PAD_X: u16 = 1;
const REASONING_GUTTER_WIDTH: usize = 4;
const REASONING_GUTTER: &str = "  │ ";
const REASONING_GUTTER_COLOR: Color = Color::Rgb(71, 85, 105);
const MAX_VISIBLE_PLAN_STEPS: usize = 6;
const PLAN_AREA_EXTRA_ROWS: usize = 3;

fn centered_rect(area: Rect, width_percent: u16, height: u16) -> Rect {
    let popup_layout = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(height), Constraint::Min(0)])
        .split(area);
    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - width_percent) / 2),
            Constraint::Percentage(width_percent),
            Constraint::Percentage((100 - width_percent) / 2),
        ])
        .split(popup_layout[0])[1]
}

pub fn draw(frame: &mut Frame, app: &mut App) {
    draw_main(frame, app, frame.area());
}

fn draw_main(frame: &mut Frame, app: &mut App, area: Rect) {
    let approval_height = match app.current_approval() {
        Some(approval) => 9 + approval_guard_extra(approval, area.width),
        None => 0,
    };
    let show_plan =
        app.agent_history.is_none() && app.user_input.is_none() && !app.plan_steps.is_empty();
    let plan_height = if show_plan {
        u16::try_from(visible_plan_steps(&app.plan_steps).len() + PLAN_AREA_EXTRA_ROWS).unwrap_or(1)
    } else {
        0
    };
    // Pending steer/queue tray directly above the composer (root session only).
    let pending_height = if app.agent_history.is_none() {
        pending_dock_height(app)
    } else {
        0
    };
    // Staged image attachment chips sit above the pending dock.
    let attachment_height = if app.agent_history.is_none() {
        attachment_dock_height(app, area.width)
    } else {
        0
    };
    // Live compaction strip (percentage + observable tokens), one row.
    let compact_height = if app.agent_history.is_none() && app.compact.is_some() {
        1
    } else {
        0
    };
    let main_task_height = u16::from(!app.main_running_tasks().is_empty());
    let code_mode_height = u16::from(
        app.presentation
            .as_deref()
            .is_some_and(|mode| matches!(mode, "code" | "auto")),
    );
    let aux_height = plan_height
        .saturating_add(compact_height)
        .saturating_add(attachment_height)
        .saturating_add(pending_height)
        .saturating_add(main_task_height)
        .saturating_add(code_mode_height);
    let composer_width = area.width.saturating_sub(COMPOSER_PAD_X * 2);
    let composer_content_height = u16::try_from(
        wrap_input(&app.input, app.cursor, usize::from(composer_width.max(1)))
            .lines
            .len()
            .clamp(1, 3),
    )
    .unwrap_or(1);
    // One padding row above and below the visible editing viewport.
    let composer_height = composer_content_height + 2;
    let command_menu_height = if let Some(menu) = app.command_menu.as_ref() {
        let status_rows = menu_status_lines(menu, usize::from(area.width.saturating_sub(2))).len();
        let desired = app.menu_item_count().clamp(3, 8) + 7 + status_rows;
        let available = area
            .height
            .saturating_sub(composer_height.saturating_add(8))
            .max(8)
            .min(area.height);
        u16::try_from(desired).unwrap_or(16).min(available)
    } else {
        0
    };
    // transcript(3) + auxiliary status stack + composer + gap + command menu + five status rows.
    let fixed_height =
        3 + approval_height + aux_height + composer_height + 1 + command_menu_height + 5;
    let agent_panel_height = if !app.has_agent_panel() {
        0
    } else {
        area.height.saturating_sub(fixed_height).clamp(1, 10)
    };

    // ask_human owns a real layout slot (like approval) so it pushes the
    // transcript instead of floating over it. It only competes when approval
    // is not also on screen (approval takes render precedence).
    let user_input_active = app.current_approval().is_none() && app.user_input.is_some();
    let user_input_desired = app
        .user_input
        .as_ref()
        .map(|state| user_input_desired_height(state, area.width))
        .unwrap_or(0);
    let chrome_height = approval_height
        + aux_height
        + composer_height
        + 1
        + command_menu_height
        + 5
        + agent_panel_height;
    // Keep at least this many transcript rows visible above the prompt.
    const MIN_TRANSCRIPT_ROWS: u16 = 5;
    let user_input_cap = area
        .height
        .saturating_sub(chrome_height)
        .saturating_sub(MIN_TRANSCRIPT_ROWS);
    let user_input_height = if user_input_active {
        user_input_desired.min(user_input_cap.max(6))
    } else {
        0
    };

    // Index map:
    // 0 transcript · 1 approval · 2 ask_human · 3 auxiliary status stack · 4 composer ·
    // 5 gap · 6 command menu · 7/9/11 status rows · 8/10 spacers · 12 agent panel.
    let chunks = Layout::vertical([
        Constraint::Min(3),
        Constraint::Length(approval_height),
        Constraint::Length(user_input_height),
        Constraint::Length(aux_height),
        Constraint::Length(composer_height),
        Constraint::Length(1),
        Constraint::Length(command_menu_height),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(agent_panel_height),
    ])
    .split(area);

    app.user_input_rect = user_input_active.then_some(chunks[2]);

    if app.agent_history.is_some() {
        draw_agent_view(frame, app, chunks[0]);
    } else {
        draw_transcript(frame, app, chunks[0]);
    }
    // chunks[3] stacks status surfaces above the composer. From the composer
    // upward the required order is code-mode tag, main-task status, then plan;
    // compact/attachment/steer docks occupy the remaining upper slots.
    let aux = chunks[3];
    let plan_y = aux.y;
    let compact_y = plan_y.saturating_add(plan_height);
    let attach_y = compact_y.saturating_add(compact_height);
    let dock_y = attach_y.saturating_add(attachment_height);
    let task_y = dock_y.saturating_add(pending_height);
    let code_mode_y = task_y.saturating_add(main_task_height);
    let plan_rect = Rect {
        x: aux.x,
        y: plan_y,
        width: aux.width,
        height: plan_height,
    };
    let compact_rect = Rect {
        x: aux.x,
        y: compact_y,
        width: aux.width,
        height: compact_height,
    };
    let attach_rect = Rect {
        x: aux.x,
        y: attach_y,
        width: aux.width,
        height: attachment_height,
    };
    let dock_rect = Rect {
        x: aux.x,
        y: dock_y,
        width: aux.width,
        height: pending_height,
    };
    let task_rect = Rect {
        x: aux.x,
        y: task_y,
        width: aux.width,
        height: main_task_height,
    };
    let code_mode_rect = Rect {
        x: aux.x,
        y: code_mode_y,
        width: aux.width,
        height: code_mode_height,
    };
    if show_plan {
        draw_plan(frame, app, plan_rect);
    }
    draw_compact(frame, app, compact_rect);
    draw_attachment_tray(frame, app, attach_rect);
    draw_pending_dock(frame, app, dock_rect);
    draw_main_task_status(frame, app, task_rect);
    draw_presentation_badge(frame, app, code_mode_rect);
    draw_composer(frame, app, chunks[4]);
    draw_model_status(frame, app, chunks[7]);
    draw_usage_status(frame, app, chunks[9]);
    draw_context_status(frame, app, chunks[11]);
    draw_agent_panel(frame, app, chunks[12]);
    draw_task_view(frame, app, area);
    draw_slash_palette(frame, app, chunks[4]);
    draw_command_menu(frame, app, chunks[6]);
    if app.current_approval().is_some() {
        // Approval input is highest-priority; paint it above agent/menu overlays.
        draw_approval(frame, app, chunks[1]);
    } else if user_input_active {
        draw_user_input(frame, app, chunks[2]);
    }
    if app.allow_all_confirm.is_some() {
        draw_allow_all_confirm(frame, app);
    }
    if let Some((x, y)) = app.menu_form_cursor {
        frame.set_cursor_position((x, y));
    }
}

/// Extra approval panel rows needed to show a wrapped safety-guard reason.
fn approval_guard_extra(approval: &crate::model::Approval, width: u16) -> u16 {
    let Some(reason) = approval.guard_reason.as_deref() else {
        return 0;
    };
    let inner = usize::from(width.saturating_sub(2)).max(20);
    let wrapped = wrap_text(&format!("⚠ {reason}"), inner).len();
    u16::try_from(wrapped.min(3)).unwrap_or(0)
}

fn dim_separator() -> Span<'static> {
    Span::styled(" · ", Style::default().dark_gray())
}

fn draw_agent_panel(frame: &mut Frame, app: &App, area: Rect) {
    if app.agents.is_empty() || area.height == 0 {
        return;
    }
    if area.height < 7 {
        draw_agent_strip(frame, app, area);
        return;
    }

    let total = app.agents.len();
    let working = app
        .agents
        .iter()
        .filter(|agent| agent_is_running(agent))
        .count();
    let idle = total.saturating_sub(working);
    let block = Block::bordered()
        .title(format!(" agents · {working} working · {idle} idle "))
        .border_style(Style::default().cyan());
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let width = usize::from(inner.width.max(1));

    let mut lines = Vec::new();
    let tab_summary = |tab: &str| {
        let open = app
            .agents
            .iter()
            .filter(|agent| App::agent_tab(agent) == tab)
            .count();
        let active = app
            .agents
            .iter()
            .filter(|agent| App::agent_tab(agent) == tab && agent_is_running(agent))
            .count();
        (open, active)
    };

    let mut tab_spans = Vec::new();
    for (index, tab) in ["subagents", "agents"].into_iter().enumerate() {
        if index > 0 {
            tab_spans.push(Span::styled("   ", Style::default()));
        }
        let (open, active) = tab_summary(tab);
        let selected_tab = app.agent_panel_tab == tab;
        let style = if selected_tab {
            Style::default()
                .bg(Color::Rgb(168, 85, 247))
                .fg(Color::White)
                .bold()
        } else {
            Style::default().dark_gray()
        };
        tab_spans.push(Span::styled(
            format!(" {tab} {open} · {active} working "),
            style,
        ));
    }
    lines.push(Line::from(tab_spans));

    let viewing_id = app.agent_history.as_ref().map(|view| view.id.clone());
    let picker_active = app.agent_picker_open;
    let selected_row = app.agent_picker_index;
    let show_main = picker_active || viewing_id.is_some();
    if show_main {
        let selected = picker_active && selected_row == 0;
        let viewing = viewing_id.is_none();
        let text = format!(
            "{} main{}",
            if selected { "❯" } else { " " },
            if viewing { "  (viewing)" } else { "" }
        );
        lines.push(if selected {
            selected_panel_line(&text, width, Color::Blue)
        } else {
            Line::from(Span::styled(text, Style::default().dark_gray()))
        });
    }

    let agents = app.panel_agents();
    let selected_agent = if picker_active && selected_row > 0 {
        selected_row.checked_sub(1)
    } else {
        None
    };
    let main_rows = usize::from(show_main);
    let task_rows = usize::from(selected_agent.is_some());
    let row_budget = usize::from(inner.height)
        .saturating_sub(2 + main_rows + task_rows)
        .max(1);
    let window = AGENT_PANEL_WINDOW.min(row_budget);
    let offset = app
        .agent_panel_offset
        .min(agents.len().saturating_sub(window));

    for visual_index in 0..window {
        let Some(agent) = agents.get(offset + visual_index).copied() else {
            break;
        };
        let panel_row = offset + visual_index + 1;
        let selected = picker_active && selected_row == panel_row;
        let reference = App::agent_reference(agent);
        let id = App::agent_id(agent);
        let name = reference
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("agent");
        let depth = reference.get("depth").and_then(Value::as_u64).unwrap_or(1) as usize;
        let running = agent
            .pointer("/progress/running")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| agent.get("state").and_then(Value::as_str) == Some("running"));
        let failed = agent.pointer("/progress/outcome").and_then(Value::as_str) == Some("failed");
        let interrupted =
            agent.pointer("/progress/outcome").and_then(Value::as_str) == Some("interrupted");
        let approvals = agent
            .pointer("/progress/pendingApprovals")
            .and_then(Value::as_u64)
            .or_else(|| {
                agent
                    .get("pendingApprovals")
                    .and_then(Value::as_array)
                    .map(|items| items.len() as u64)
            })
            .unwrap_or(0);
        let tool = agent
            .pointer("/progress/activeTool/name")
            .and_then(Value::as_str);
        let tool_args = agent.pointer("/progress/activeTool/args");
        let last_text = agent
            .pointer("/progress/lastText")
            .and_then(Value::as_str)
            .unwrap_or("");

        let dot_color = if approvals > 0 {
            Color::Yellow
        } else if running {
            Color::Rgb(34, 211, 238)
        } else if failed {
            Color::Red
        } else {
            Color::DarkGray
        };
        let indent = "  ".repeat(depth.saturating_sub(1));
        let is_agent_kind = App::agent_tab(agent) == "agents";
        let badge = if is_agent_kind {
            " [agent]"
        } else {
            " [subagent]"
        };
        let background = reference.get("background").and_then(Value::as_bool) == Some(true);
        let bg_tag = if background { " [bg]" } else { "" };
        let viewing = if viewing_id.as_deref() == Some(id) {
            "  (viewing)"
        } else {
            ""
        };
        let status = if approvals > 0 {
            "waiting for approval".to_string()
        } else if running {
            "working".to_string()
        } else if failed {
            "failed".to_string()
        } else if interrupted {
            "interrupted".to_string()
        } else {
            "idle".to_string()
        };
        let activity = if let Some(tool) = tool {
            let args = tool_args
                .map(|args| crate::model::preview(args, 70))
                .unwrap_or_default();
            format!("⏺ {tool} {args}")
        } else if !last_text.is_empty() {
            format!(
                "“{}”",
                crate::model::preview(&Value::String(last_text.to_string()), 80)
            )
        } else {
            String::new()
        };
        let detail = if activity.is_empty() {
            status
        } else {
            format!("{status} · {activity}")
        };
        let name = truncate_to_width(name, 28);
        let prefix = format!("  {indent}● {name}{badge}{bg_tag}{viewing}  ");
        let detail_width = width.saturating_sub(UnicodeWidthStr::width(prefix.as_str()));
        let detail = truncate_to_width(&detail, detail_width.max(8));

        if selected {
            let text = format!("❯ {indent}● {name}{badge}{bg_tag}{viewing}  {detail}");
            lines.push(selected_panel_line(&text, width, Color::Blue));
            if let Some(task) = agent.pointer("/progress/task").and_then(Value::as_str) {
                let task = if task.trim().is_empty() { "…" } else { task };
                lines.push(Line::from(Span::styled(
                    truncate_to_width(&format!("    task: {task}"), width),
                    Style::default().dark_gray().italic(),
                )));
            }
        } else {
            let mut spans = vec![
                Span::styled("  ", Style::default()),
                Span::styled(indent, Style::default().dark_gray()),
                Span::styled("● ", Style::default().fg(dot_color)),
                Span::styled(name, Style::default().bold().magenta()),
                Span::styled(
                    badge,
                    if is_agent_kind {
                        Style::default().yellow()
                    } else {
                        Style::default().dark_gray()
                    },
                ),
            ];
            if background {
                spans.push(Span::styled(
                    " [bg]",
                    Style::default().fg(Color::Rgb(34, 211, 238)).bold(),
                ));
            }
            if !viewing.is_empty() {
                spans.push(Span::styled(viewing, Style::default().green()));
            }
            spans.push(Span::styled(
                format!("  {detail}"),
                Style::default().dark_gray(),
            ));
            lines.push(Line::from(spans));
        }
    }

    let visible_end = (offset + window).min(agents.len());
    let position = if agents.len() > window {
        format!(" · {}-{}/{}", offset + 1, visible_end, agents.len())
    } else {
        String::new()
    };
    let task_hint = if app.has_running_tasks() {
        " · o task tree"
    } else {
        ""
    };
    let hint = if picker_active {
        format!("↑/↓ choose · ←/→ tab · Enter switch view · Esc{position}{task_hint}")
    } else if viewing_id.is_some() {
        format!("↓ empty line to choose main / another agent · Esc back{task_hint}")
    } else {
        format!("↓ choose agent{task_hint}")
    };
    lines.push(Line::from(Span::styled(
        truncate_to_width(&hint, width),
        Style::default().dark_gray(),
    )));
    frame.render_widget(Paragraph::new(lines), inner);
}

fn draw_task_view(frame: &mut Frame, app: &mut App, area: Rect) {
    if !app.task_view_open {
        app.task_view_close_rect = None;
        return;
    }
    if !app.has_running_tasks() {
        app.close_task_view();
        return;
    }

    let width = area.width.saturating_sub(8).clamp(48, 72);
    let height = area.height.saturating_sub(4).clamp(12, 26);
    let rect = Rect {
        x: area.x + area.width.saturating_sub(width) / 2,
        y: area.y + area.height.saturating_sub(height) / 2,
        width,
        height,
    };
    frame.render_widget(Clear, rect);
    let block = Block::bordered()
        .title(" Tasks ")
        .border_style(Style::default().fg(Color::Rgb(34, 211, 238)));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    let close_rect = Rect {
        x: rect.x + rect.width.saturating_sub(4),
        y: rect.y,
        width: 3,
        height: 1,
    };
    app.task_view_close_rect = Some(close_rect);
    frame.render_widget(
        Paragraph::new("[x]").style(Style::default().fg(Color::Red).bold()),
        close_rect,
    );

    let layout = Layout::vertical([Constraint::Min(0), Constraint::Length(1)]).split(inner);
    let body = layout[0];
    let footer = layout[1];
    let groups = app.task_view_groups();
    let entry_count = app.task_view_entries().len();
    if app.task_view_selection >= entry_count {
        app.task_view_selection = entry_count.saturating_sub(1);
    }

    let now_ms = crate::model::now_unix_ms();
    let mut lines = Vec::new();
    let mut selected_line: Option<usize> = None;
    let mut flat_index = 0;
    for group in groups {
        let indent = "  ".repeat(group.depth.saturating_sub(1));
        let header = format!("{indent}▸ {} · {} task(s)", group.name, group.entries.len());
        lines.push(Line::from(Span::styled(
            truncate_to_width(&header, body.width as usize),
            Style::default().bold().fg(Color::Cyan),
        )));
        for row in group.entries {
            let selected = flat_index == app.task_view_selection;
            if selected {
                selected_line = Some(lines.len());
            }
            let status = row.status();
            let color = match status {
                "running" => Color::Rgb(34, 211, 238),
                "completed" => Color::Green,
                "failed" => Color::Red,
                "killed" => Color::DarkGray,
                _ => Color::DarkGray,
            };
            let kind = match &row {
                crate::model::DetailTaskRow::Agent(_) => "agent",
                crate::model::DetailTaskRow::Process(task) if task.orphaned => "orphan",
                crate::model::DetailTaskRow::Process(_) => "proc",
            };
            let label = format!(
                "{} [{kind}] {:<9} {} · {} · {}",
                if selected { "❯" } else { "  " },
                status,
                truncate_to_width(row.title(), (body.width as usize).saturating_sub(42)),
                row.id(),
                crate::model::format_task_age(row.age_ms(now_ms)),
            );
            if selected {
                lines.push(selected_panel_line(
                    &label,
                    body.width as usize,
                    Color::Blue,
                ));
            } else {
                lines.push(Line::from(Span::styled(label, Style::default().fg(color))));
            }
            flat_index += 1;
        }
    }

    if lines.is_empty() {
        lines.push(Line::from(Span::styled(
            "  No tasks yet. Start an agent or background shell command.",
            Style::default().dark_gray(),
        )));
    }

    let viewport = body.height as usize;
    let selected = selected_line.unwrap_or(0);
    let mut scroll = app.task_view_scroll;
    if selected < scroll {
        scroll = selected;
    } else if selected >= scroll.saturating_add(viewport) {
        scroll = selected.saturating_add(1).saturating_sub(viewport);
    }
    app.task_view_scroll = scroll;
    frame.render_widget(Paragraph::new(lines).scroll((scroll as u16, 0)), body);
    frame.render_widget(
        Paragraph::new(Span::styled(
            "↑/↓ select · Enter open · x kill · Esc close",
            Style::default().dark_gray(),
        )),
        footer,
    );
}

fn agent_is_running(agent: &Value) -> bool {
    agent
        .pointer("/progress/running")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| agent.get("state").and_then(Value::as_str) == Some("running"))
}

fn selected_panel_line(text: &str, width: usize, accent: Color) -> Line<'static> {
    let mut text = truncate_to_width(text, width);
    let used = UnicodeWidthStr::width(text.as_str());
    text.push_str(&" ".repeat(width.saturating_sub(used)));
    Line::from(Span::styled(
        text,
        Style::default().bg(accent).fg(Color::White).bold(),
    ))
}

fn truncate_to_width(text: &str, max_width: usize) -> String {
    if max_width == 0 {
        return String::new();
    }
    if UnicodeWidthStr::width(text) <= max_width {
        return text.to_string();
    }
    let mut out = String::new();
    let mut used = 0usize;
    for ch in text.chars() {
        let char_width = ch.width().unwrap_or(0);
        if used.saturating_add(char_width).saturating_add(1) > max_width {
            break;
        }
        out.push(ch);
        used += char_width;
    }
    out.push('…');
    out
}

fn draw_agent_view(frame: &mut Frame, app: &mut App, area: Rect) {
    app.block_regions.clear();
    app.copy_regions.clear();
    app.link_regions.clear();
    let Some(view) = app.agent_history.as_ref() else {
        return;
    };

    let width = usize::from(area.width.max(1));
    let height = usize::from(area.height.max(1));
    let scroll = view.scroll;
    let short_id = view.id.chars().take(8).collect::<String>();
    let header = truncate_to_width(
        &format!(
            "● {} · {short_id} · its own transcript · type + Enter messages this agent · ↓/Enter main to switch · Esc",
            view.name
        ),
        width,
    );

    let mut content = vec![
        Line::from(Span::styled(header, Style::default().bold().magenta())),
        Line::from(""),
    ];
    let mut content_meta = vec![crate::markdown::TranscriptLineMeta::default(); content.len()];

    if let Some(error) = &view.error {
        content.push(Line::from(Span::styled(
            error.clone(),
            Style::default().red(),
        )));
        content_meta.push(crate::markdown::TranscriptLineMeta::default());
    }

    let prefix = content.len();
    let rendered = render_transcript_rows(
        &view.rows,
        width,
        prefix,
        &app.expanded_blocks,
        &view.running_tools,
        &view.nested_tools,
    );
    let block_spans = rendered.blocks;
    let copy_targets = rendered.copies;
    let link_targets = rendered.links;
    content.extend(rendered.lines);
    content_meta.extend(rendered.meta);
    for item in &view.pending_notifications {
        content.push(pending_line(item, width, None));
        content_meta.push(crate::markdown::TranscriptLineMeta::default());
    }
    apply_copy_feedback(&mut content, &copy_targets, app.copy_feedback);

    let scroll = clamp_backlog(scroll, content.len(), height);
    if let Some(view) = app.agent_history.as_mut() {
        view.scroll = scroll;
    }
    let range = visible_window(content.len(), height, scroll);
    app.transcript_origin_x = area.x;
    app.transcript_origin_y = area.y;
    app.transcript_rect = area;
    app.transcript_window_start = range.start;
    app.transcript_lines = content
        .iter()
        .map(|line| {
            let text: String = line
                .spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect();
            text.trim_end().to_string()
        })
        .collect();
    debug_assert_eq!(app.transcript_lines.len(), content_meta.len());
    app.transcript_meta = content_meta;

    for (id, start, end) in block_spans {
        let visible_start = start.max(range.start);
        let visible_end = end.min(range.end);
        if visible_start < visible_end {
            app.block_regions.push(crate::model::BlockRegion {
                id,
                y: area.y.saturating_add((visible_start - range.start) as u16),
                height: (visible_end - visible_start) as u16,
            });
        }
    }

    record_copy_regions(app, copy_targets, &range, area);
    record_link_regions(app, link_targets, &range, area);

    let mut visible_content = content[range.clone()].to_vec();
    apply_tool_shimmer(
        &mut visible_content,
        range.start,
        prefix,
        &rendered.shimmer,
        app.tick,
    );
    frame.render_widget(Paragraph::new(visible_content), area);
    paint_transcript_selection(frame, app, area, &range);
}

fn draw_agent_strip(frame: &mut Frame, app: &App, area: Rect) {
    if app.agents.is_empty() || area.height == 0 {
        return;
    }
    let mut spans = vec![Span::styled(" agents ", Style::default().cyan().bold())];
    for (index, agent) in app.agents.iter().take(3).enumerate() {
        let reference = agent.get("subagent").unwrap_or(agent);
        let name = reference
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("agent");
        let state = agent.get("state").and_then(Value::as_str).unwrap_or("");
        let active_tool = agent
            .pointer("/progress/activeTool/name")
            .and_then(Value::as_str);
        if index > 0 {
            spans.push(Span::styled(" │ ", Style::default().dark_gray()));
        }
        spans.push(Span::styled(name.to_string(), Style::default().bold()));
        if reference.get("background").and_then(Value::as_bool) == Some(true) {
            spans.push(Span::styled(
                " bg",
                Style::default().fg(Color::Rgb(34, 211, 238)).bold(),
            ));
        }
        if let Some(tool) = active_tool {
            spans.push(Span::styled(
                format!(" ⏺ {tool}"),
                Style::default().magenta(),
            ));
        } else if !state.is_empty() {
            spans.push(Span::styled(
                format!(" · {state}"),
                Style::default().dark_gray(),
            ));
        }
    }
    if app.agents.len() > 3 {
        spans.push(Span::styled(
            format!(" +{}", app.agents.len() - 3),
            Style::default().dark_gray(),
        ));
    }
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn visible_plan_steps(steps: &[PlanStep]) -> &[PlanStep] {
    if steps.len() <= MAX_VISIBLE_PLAN_STEPS {
        return steps;
    }
    let active = steps
        .iter()
        .position(|step| step.status == PlanStatus::InProgress)
        .unwrap_or(0);
    let start = active
        .saturating_sub(MAX_VISIBLE_PLAN_STEPS / 2)
        .min(steps.len() - MAX_VISIBLE_PLAN_STEPS);
    &steps[start..start + MAX_VISIBLE_PLAN_STEPS]
}

/// Approximate completion percentage for the live compaction strip.
///
/// The summarizer stream reports text deltas but never the total summary
/// length, so an exact model-progress fraction is unknowable. This is an
/// explicit, bounded estimate: observed output tokens over a conservative
/// dense-checkpoint budget (about 1/8 of the source), mapped into 12..=90 for
/// the `summarizing` phase. It never reaches 100 until the terminal `done`
/// event; the strip prefixes the number with `~` to mark it as an estimate.
pub fn compact_progress_percent(
    phase: &str,
    output_tokens: Option<u64>,
    source_tokens: Option<u64>,
) -> u8 {
    match phase {
        "done" => 100,
        "start" => 8,
        "summarizing" => {
            let observed = output_tokens.unwrap_or(0) as f64;
            let source = source_tokens.unwrap_or(0);
            let budget = (source / 8).clamp(200, 4_000).max(200) as f64;
            let fraction = (observed / budget).clamp(0.0, 1.0);
            (12.0 + 78.0 * fraction).round() as u8
        }
        _ => 0,
    }
}

/// Filled/empty block bar for the approximate compact percentage.
pub fn compact_bar(percent: u8, width: usize) -> String {
    let width = width.max(4);
    let filled = (width * usize::from(percent)).div_ceil(100).min(width);
    let mut bar = String::with_capacity(width);
    bar.extend(std::iter::repeat_n('█', filled));
    bar.extend(std::iter::repeat_n('░', width - filled));
    bar
}

fn draw_compact(frame: &mut Frame, app: &App, area: Rect) {
    let Some(state) = &app.compact else { return };
    if area.width == 0 || area.height == 0 {
        return;
    }
    let percent = compact_progress_percent(&state.phase, state.output_tokens, state.source_tokens);
    let spinner = SPINNER[(app.tick / 2) % SPINNER.len()];
    let bar_width = usize::from(area.width).saturating_sub(36).clamp(8, 20);
    let mut spans = vec![
        Span::styled(format!("  {spinner} "), Style::default().fg(Color::Cyan)),
        Span::styled("Compacting", Style::default().fg(Color::Cyan).bold()),
        Span::raw(" "),
        Span::styled(
            format!("[{}]", compact_bar(percent, bar_width)),
            Style::default().fg(Color::Rgb(56, 189, 248)),
        ),
        Span::styled(
            format!(" ~{percent}%"),
            Style::default().fg(Color::Yellow).bold(),
        ),
    ];
    if let Some(output) = state.output_tokens {
        spans.push(Span::styled(
            format!(" · {} summary tok", format_compact(output)),
            Style::default().dark_gray(),
        ));
    }
    if let Some(source) = state.source_tokens {
        spans.push(Span::styled(
            format!(" · {} source tok", format_compact(source)),
            Style::default().dark_gray(),
        ));
    }
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn draw_plan(frame: &mut Frame, app: &App, area: Rect) {
    let lines = render_plan_area_lines(
        visible_plan_steps(&app.plan_steps),
        app.tick,
        usize::from(area.width),
    );
    frame.render_widget(Paragraph::new(lines), area);
}

fn render_plan_area_lines(steps: &[PlanStep], tick: usize, width: usize) -> Vec<Line<'static>> {
    let mut lines = Vec::with_capacity(steps.len() + PLAN_AREA_EXTRA_ROWS);
    // One quiet row above the header/steps and one between steps and composer.
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "  plan",
        Style::default().fg(Color::Rgb(143, 173, 153)).bold(),
    )));
    lines.extend(render_plan_lines(steps, tick, width));
    lines.push(Line::from(""));
    lines
}

fn render_plan_lines(steps: &[PlanStep], tick: usize, width: usize) -> Vec<Line<'static>> {
    let spinner = SPINNER[(tick / 2) % SPINNER.len()];
    let text_width = width.saturating_sub(4).max(1);
    steps
        .iter()
        .map(|step| {
            let text = truncate_to_width(&step.text, text_width);
            match step.status {
                PlanStatus::InProgress => Line::from(shimmer_text(
                    &format!("  {spinner} {text}"),
                    tick,
                    (34, 211, 238),
                    true,
                )),
                PlanStatus::Pending => Line::from(vec![
                    Span::styled("  ○ ", Style::default().fg(Color::White)),
                    Span::styled(text, Style::default().fg(Color::White)),
                ]),
                PlanStatus::Completed => Line::from(vec![
                    Span::styled("  ✓ ", Style::default().fg(Color::Rgb(134, 179, 150))),
                    Span::styled(text, Style::default().fg(Color::Rgb(148, 163, 184))),
                ]),
            }
        })
        .collect()
}

fn draw_main_task_status(frame: &mut Frame, app: &App, area: Rect) {
    if area.height == 0 {
        return;
    }
    let tasks = app.main_running_tasks();
    if tasks.is_empty() {
        return;
    }

    let labels = tasks
        .iter()
        .map(|task| {
            let title = task.title();
            if title.trim().is_empty() {
                task.id().to_string()
            } else {
                title.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(" · ");
    let text = format!("◆ main tasks · {} running · {}", tasks.len(), labels);
    let line = Line::from(Span::styled(
        truncate_to_width(&text, usize::from(area.width)),
        Style::default().fg(Color::Rgb(168, 85, 247)).bold(),
    ));
    frame.render_widget(Paragraph::new(line), area);
}

fn draw_presentation_badge(frame: &mut Frame, app: &App, area: Rect) {
    let label = match app.presentation.as_deref() {
        Some("code") => Some(" code mode "),
        Some("auto") => Some(" code mode auto "),
        _ => None,
    };
    let Some(label) = label else { return };
    let width = u16::try_from(label.chars().count()).unwrap_or(14);
    let rect = Rect::new(area.right().saturating_sub(width), area.y, width, 1);
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            label,
            Style::default()
                .fg(Color::White)
                .bg(Color::Indexed(24))
                .bold(),
        )))
        .alignment(Alignment::Right),
        rect,
    );
}

const PENDING_DOCK_MAX_ROWS: usize = 3;

fn pending_dock_height(app: &App) -> u16 {
    if app.pending_inputs.is_empty() {
        return 0;
    }
    // One trailing blank row separates the list from the composer slab.
    u16::try_from(app.pending_inputs.len().min(PENDING_DOCK_MAX_ROWS) + 1).unwrap_or(1)
}

/// Maximum chip flow rows reserved above the composer before an overflow hint.
const ATTACHMENT_DOCK_MAX_ROWS: usize = 3;

/// Chips carry a one-cell leading indent and one-cell pill padding on each side.
fn attachment_chip_tokens(app: &App) -> Vec<String> {
    app.pending_attachments
        .iter()
        .map(|attachment| format!(" {} ", attachments::chip_label(attachment)))
        .collect()
}

fn attachment_dock_height(app: &App, area_width: u16) -> u16 {
    if app.pending_attachments.is_empty() {
        return 0;
    }
    let width = usize::from(area_width.saturating_sub(2)).max(1);
    let tokens = attachment_chip_tokens(app);
    let rows = attachments::flow_chip_rows(&tokens, width, 1);
    u16::try_from(rows.len().min(ATTACHMENT_DOCK_MAX_ROWS)).unwrap_or(1)
}

/// Renders staged image chips (`📎 name · size`) above the composer. Chips flow
/// into at most three rows; overflow is summarized with a `+N more` hint.
fn draw_attachment_tray(frame: &mut Frame, app: &App, area: Rect) {
    if area.height == 0 || app.pending_attachments.is_empty() {
        return;
    }
    let width = usize::from(area.width.saturating_sub(2)).max(1);
    let tokens = attachment_chip_tokens(app);
    let rows = attachments::flow_chip_rows(&tokens, width, 1);
    let max_rows = usize::from(area.height).min(ATTACHMENT_DOCK_MAX_ROWS);
    let visible_count = rows
        .iter()
        .take(max_rows)
        .map(std::vec::Vec::len)
        .sum::<usize>();
    let hidden_count = app.pending_attachments.len().saturating_sub(visible_count);

    let chip_style = Style::default()
        .fg(Color::Rgb(186, 230, 253))
        .bg(Color::Rgb(12, 74, 110));
    let hint_style = Style::default().fg(Color::Rgb(148, 163, 184));
    let mut lines = Vec::with_capacity(max_rows);
    for (row_index, indices) in rows.iter().take(max_rows).enumerate() {
        let mut spans = vec![Span::styled("  ", Style::default())];
        for (position, index) in indices.iter().enumerate() {
            if position > 0 {
                spans.push(Span::styled(" ", Style::default()));
            }
            spans.push(Span::styled(tokens[*index].clone(), chip_style));
        }
        if row_index == max_rows.saturating_sub(1) && hidden_count > 0 {
            spans.push(Span::styled(format!(" +{hidden_count} more"), hint_style));
        }
        lines.push(Line::from(spans));
    }
    frame.render_widget(Paragraph::new(lines), area);
}

/// Backgroundless pending list above the composer: steers target the active
/// turn (cyan) while queued messages wait for the next turn (teal). The reserved
/// trailing row from [`pending_dock_height`] isolates it from the input slab.
fn draw_pending_dock(frame: &mut Frame, app: &App, area: Rect) {
    if area.height == 0 || app.pending_inputs.is_empty() {
        return;
    }
    let width = usize::from(area.width.saturating_sub(1));
    let lines: Vec<Line<'static>> = app
        .pending_inputs
        .iter()
        .take(PENDING_DOCK_MAX_ROWS)
        .map(|item| pending_line(item, width, app.current_turn_id.as_deref()))
        .collect();
    // No block/background: pending text stays in the transcript layer until the
    // kernel delivers it; the extra trailing row provides the visual gap.
    frame.render_widget(Paragraph::new(lines), area);
}

fn pending_line(item: &PendingInput, width: usize, current_turn_id: Option<&str>) -> Line<'static> {
    let (icon, tag, icon_style, tag_style) = match &item.kind {
        PendingKind::Notification(label) => (
            "◆",
            format!("pending · {label}"),
            Style::new().magenta().bold(),
            Style::new().magenta(),
        ),
        PendingKind::Steer => {
            let turn = item
                .turn_id
                .as_deref()
                .or(current_turn_id)
                .map(PendingInput::short_turn_id)
                .unwrap_or_else(|| "?".to_string());
            (
                "↳",
                format!("steer · turn {turn}"),
                Style::default().fg(Color::Cyan).bold(),
                Style::default().fg(Color::Cyan),
            )
        }
        PendingKind::Queue => (
            "⇥",
            "queue · next turn".to_string(),
            Style::default().fg(Color::Rgb(45, 212, 191)).bold(),
            Style::default().fg(Color::Rgb(45, 212, 191)),
        ),
    };
    let prefix = format!("  {icon} {tag}  ");
    let text_width = width.saturating_sub(prefix.chars().count()).max(1);
    let display = item.display_text();
    let text = truncate_to_width(&display, text_width);
    Line::from(vec![
        Span::styled(format!("  {icon} "), icon_style),
        Span::styled(tag, tag_style),
        Span::styled("  ", Style::default().dim()),
        Span::styled(text, Style::default().fg(Color::White)),
    ])
}

fn draw_slash_palette(frame: &mut Frame, app: &App, composer: Rect) {
    let matches = app.slash_command_matches();
    if matches.is_empty() {
        return;
    }
    let rows = matches.len().min(6);
    let height = u16::try_from(rows + 2).unwrap_or(8);
    let width = frame.area().width.min(96);
    let y = composer.y.saturating_sub(height);
    let area = Rect::new(0, y, width, height);
    frame.render_widget(ratatui::widgets::Clear, area);
    let block = Block::bordered()
        .title(" / commands ")
        .border_style(Style::default().cyan());
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let selected = app.command_index.min(rows.saturating_sub(1));
    let lines = matches
        .iter()
        .take(rows)
        .enumerate()
        .map(|(index, command)| {
            let name = command.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let description = command
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let argument = command
                .get("argumentHint")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let base = if index == selected {
                Style::default().bg(Color::Blue).fg(Color::White).bold()
            } else {
                Style::default()
            };
            Line::from(vec![
                Span::styled(format!(" /{name} "), base),
                Span::styled(argument.to_string(), base.fg(Color::Yellow)),
                Span::styled(
                    format!("  {description}"),
                    base.fg(Color::Rgb(148, 163, 184)),
                ),
            ])
        })
        .collect::<Vec<_>>();
    frame.render_widget(Paragraph::new(lines), inner);
}

fn menu_status_lines(menu: &Value, width: usize) -> Vec<String> {
    let Some(raw_lines) = menu.get("lines").and_then(Value::as_array) else {
        return Vec::new();
    };
    let width = width.max(1);
    let mut rendered = Vec::new();
    for raw_line in raw_lines.iter().filter_map(Value::as_str) {
        for line in wrap_text(raw_line, width) {
            if rendered.len() >= MENU_MAX_STATUS_LINES {
                return rendered;
            }
            rendered.push(line);
        }
    }
    rendered
}

fn menu_item_label_style(item: &Value, active: bool) -> Style {
    let tone = item
        .get("tone")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let tone_color = match tone {
        "error" => Some(Color::Red),
        "warn" => Some(Color::Yellow),
        "ok" => Some(Color::Green),
        "muted" => Some(Color::DarkGray),
        _ => None,
    };
    let mut style = Style::default();
    if let Some(color) = tone_color {
        style = style.fg(color);
    }
    if active {
        style = style.bg(Color::Blue).bold();
        if tone_color.is_none() {
            style = style.fg(Color::White);
        }
    }
    style
}

fn draw_command_menu(frame: &mut Frame, app: &mut App, area: Rect) {
    if app.command_menu.is_none() || area.height == 0 {
        return;
    }
    let menu = app.command_menu.clone().unwrap_or(Value::Null);
    let items = app.filtered_menu_items();
    frame.render_widget(ratatui::widgets::Clear, area);

    let title = menu.get("title").and_then(|v| v.as_str()).unwrap_or("Menu");
    let block = Block::bordered()
        .title(format!(" {title} "))
        .border_style(Style::default().cyan());
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if inner.height == 0 {
        return;
    }

    let selected = app.menu_index.min(items.len().saturating_sub(1));
    let mut lines = Vec::new();
    if let Some(tabs) = menu.get("tabs").and_then(|v| v.as_array()) {
        let mut tab_spans = Vec::new();
        for (index, tab) in tabs.iter().enumerate() {
            if index > 0 {
                tab_spans.push(Span::styled("  ·  ", Style::default().dark_gray()));
            }
            let label = tab.get("label").and_then(|v| v.as_str()).unwrap_or("");
            let active = tab.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
            let style = if active {
                Style::default()
                    .bg(Color::Rgb(168, 85, 247))
                    .fg(Color::White)
                    .bold()
            } else {
                Style::default().dark_gray()
            };
            tab_spans.push(Span::styled(
                if active {
                    format!(" {label} ")
                } else {
                    label.to_string()
                },
                style,
            ));
        }
        lines.push(Line::from(tab_spans));
    }
    if !app.menu_filter.is_empty() {
        lines.push(Line::from(Span::styled(
            format!("filter: {}", app.menu_filter),
            Style::default().dark_gray(),
        )));
    }

    let header_rows = lines.len();
    // Reserve one row for the footer and one for an item/empty message before
    // truncating status text on very short terminals.
    let status_budget = usize::from(inner.height)
        .saturating_sub(header_rows)
        .saturating_sub(2);
    let mut status_lines = menu_status_lines(&menu, inner.width as usize);
    status_lines.truncate(status_budget.min(MENU_MAX_STATUS_LINES));
    for status_line in status_lines {
        lines.push(Line::from(Span::styled(
            status_line,
            Style::default().dark_gray(),
        )));
    }
    let status_rows = lines.len() - header_rows;

    let item_budget = usize::from(inner.height)
        .saturating_sub(header_rows)
        .saturating_sub(status_rows)
        .saturating_sub(1);
    let item_window = MENU_WINDOW.min(item_budget);
    let menu_offset = selected.saturating_sub(item_window.saturating_sub(1));
    let preview_budget = item_budget.saturating_sub(item_window);

    if items.is_empty() {
        if item_budget > 0 {
            if let Some(empty) = menu.get("empty").and_then(|v| v.as_str()) {
                lines.push(Line::from(Span::styled(
                    empty,
                    Style::default().dark_gray(),
                )));
            }
        }
    } else {
        for (index, item) in items.iter().enumerate().skip(menu_offset).take(item_window) {
            let label = item.get("label").and_then(|v| v.as_str()).unwrap_or("");
            let detail = item.get("detail").and_then(|v| v.as_str()).unwrap_or("");
            let active = index == selected;
            let loading = item
                .get("loading")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let prefix_style = if active {
                Style::default().bg(Color::Blue).fg(Color::White).bold()
            } else {
                Style::default()
            };
            let label_style = menu_item_label_style(item, active);
            let detail_style = if active {
                prefix_style.dim()
            } else {
                Style::default().dim()
            };
            let mut row_spans = vec![Span::styled(if active { "❯ " } else { "  " }, prefix_style)];
            if loading {
                let spinner_style = Style::default().fg(Color::Cyan).bold();
                let spinner_style = if active {
                    spinner_style.bg(Color::Blue)
                } else {
                    spinner_style
                };
                row_spans.push(Span::styled(
                    format!("{} ", SPINNER[app.tick % SPINNER.len()]),
                    spinner_style,
                ));
            }
            row_spans.push(Span::styled(label.to_string(), label_style));
            if !detail.is_empty() {
                row_spans.push(Span::styled(format!("  {detail}"), detail_style));
            }
            lines.push(Line::from(row_spans));

            if active {
                if let Some(preview) = item.get("preview").and_then(|v| v.as_array()) {
                    let preview_count = preview
                        .iter()
                        .filter_map(|v| v.as_str())
                        .take(2)
                        .count()
                        .min(preview_budget);
                    for preview_line in preview
                        .iter()
                        .filter_map(|v| v.as_str())
                        .take(preview_count)
                    {
                        lines.push(Line::from(Span::styled(
                            format!("   {preview_line}"),
                            Style::default().dark_gray(),
                        )));
                    }
                }
            }
        }
    }
    let form = app.menu_form.clone();
    if let Some(form) = form {
        let field_style = |active: bool| {
            if active {
                Style::default()
                    .fg(Color::White)
                    .bg(Color::Rgb(168, 85, 247))
                    .bold()
            } else {
                Style::default().fg(Color::White)
            }
        };
        let context_prefix = "Context window (200k/1M): ";
        let ratio_prefix = "Compaction ratio (0..1): ";
        let context_active = form.active == 0;
        let ratio_active = form.active == 1;
        lines.push(Line::from(vec![
            Span::styled(
                if context_active { "❯ " } else { "  " },
                Style::default().fg(Color::Cyan).bold(),
            ),
            Span::styled(context_prefix, Style::default().fg(Color::Cyan).bold()),
            Span::styled(form.context_window.clone(), field_style(context_active)),
        ]));
        lines.push(Line::from(vec![
            Span::styled(
                if ratio_active { "❯ " } else { "  " },
                Style::default().fg(Color::Cyan).bold(),
            ),
            Span::styled(ratio_prefix, Style::default().fg(Color::Cyan).bold()),
            Span::styled(form.ratio.clone(), field_style(ratio_active)),
        ]));
        let error = form.error.clone();
        if let Some(error) = error {
            lines.push(Line::from(Span::styled(
                error,
                Style::default().fg(Color::Red),
            )));
        }
        let active_value = if context_active {
            &form.context_window
        } else {
            &form.ratio
        };
        let prefix = if context_active {
            context_prefix
        } else {
            ratio_prefix
        };
        let rows_after_active = if form.error.is_some() { 2 } else { 1 };
        let cursor_x = inner.x
            + u16::try_from(
                UnicodeWidthStr::width(prefix) + UnicodeWidthStr::width(active_value.as_str()),
            )
            .unwrap_or(0);
        let cursor_y = inner
            .y
            .saturating_add(inner.height.saturating_sub(rows_after_active));
        app.menu_form_cursor = Some((cursor_x, cursor_y));
    } else {
        lines.push(Line::from(Span::styled(
            "↑↓ move · ←→ tabs · Enter select · type filter · r reload · Esc close",
            Style::default().dark_gray(),
        )));
        app.menu_form_cursor = None;
    }
    frame.render_widget(Paragraph::new(lines), inner);
}

fn draw_model_status(frame: &mut Frame, app: &App, area: Rect) {
    if let Some(status) = &app.upgrade_status {
        let area = frame.area();
        let popup = ratatui::widgets::Block::default()
            .title(" UnAgent Upgrade ")
            .borders(ratatui::widgets::Borders::ALL)
            .border_style(Style::new().cyan());
        let paragraph = Paragraph::new(status.as_str())
            .block(popup)
            .alignment(Alignment::Center)
            .wrap(ratatui::widgets::Wrap { trim: true });
        let rect = centered_rect(area, 55, 5);
        frame.render_widget(Clear, rect);
        frame.render_widget(paragraph, rect);
    }
    if let Some(status) = &app.connection_status {
        let line = Line::from(Span::styled(
            status.clone(),
            Style::default().fg(Color::Yellow).bold(),
        ));
        frame.render_widget(Paragraph::new(line), area);
        return;
    }

    let model = app.model_display();
    let mut spans = vec![Span::styled(model, Style::default().bold().cyan())];

    if let Some(reasoning) = &app.reasoning {
        spans.push(dim_separator());
        spans.push(Span::styled("effort ", Style::default().cyan()));
        spans.push(Span::styled(reasoning.clone(), Style::default().magenta()));
    }

    if let Some(limit) = app.context_limit {
        let ratio = if app.requests == 0 || limit == 0 {
            0.0
        } else {
            app.last_input_tokens as f64 / limit as f64
        };
        let color = if ratio >= 0.8 {
            Color::Red
        } else if ratio >= 0.5 {
            Color::Yellow
        } else {
            Color::Green
        };
        spans.push(dim_separator());
        spans.push(Span::styled("context ", Style::default().cyan()));
        spans.push(Span::styled(
            format!("{:.0}%", ratio * 100.0),
            Style::default().fg(color),
        ));
        spans.push(Span::styled(
            format!(
                " {}/{}",
                format_compact(app.last_input_tokens),
                format_compact(limit)
            ),
            Style::default().dark_gray(),
        ));
    }

    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn draw_usage_status(frame: &mut Frame, app: &App, area: Rect) {
    let mut spans = if app.requests == 0 {
        vec![
            Span::styled("tokens", Style::default().blue()),
            Span::styled(" 0 in · 0 out", Style::default().dark_gray()),
        ]
    } else {
        vec![
            Span::styled("tokens", Style::default().blue()),
            Span::raw(format!(" {}", format_compact(app.input_tokens))),
            Span::styled(" in", Style::default().blue()),
            Span::styled(" /", Style::default().dark_gray()),
            Span::raw(format!(" {}", format_compact(app.output_tokens))),
            Span::styled(" out", Style::default().blue()),
        ]
    };

    if app.requests > 0 {
        spans.push(dim_separator());
        spans.push(Span::styled("cache ", Style::default().blue()));
        if app.cache_base == 0 {
            spans.push(Span::styled("n/a", Style::default().dark_gray()));
        } else {
            let hit = app.cache_read as f64 / app.cache_base as f64;
            let color = if hit >= 0.5 {
                Color::Green
            } else if hit >= 0.2 {
                Color::Yellow
            } else {
                Color::Red
            };
            spans.push(Span::styled(
                format!("{:.0}%", hit * 100.0),
                Style::default().fg(color),
            ));
        }

        if app.output_generation_ms > 0 {
            let tps = app.timed_output as f64 / (app.output_generation_ms as f64 / 1000.0);
            spans.push(dim_separator());
            spans.push(Span::styled(
                format!("{:.0} tok/s", tps),
                Style::default().cyan(),
            ));
        }

        if app.reasoning_tokens > 0 {
            spans.push(dim_separator());
            spans.push(Span::styled("reasoning ", Style::default().blue()));
            spans.push(Span::styled(
                format_compact(app.reasoning_tokens),
                Style::default().dark_gray(),
            ));
        }

        spans.push(dim_separator());
        spans.push(Span::styled(
            format!("{} req", app.requests),
            Style::default().dark_gray(),
        ));
    }

    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn draw_context_status(frame: &mut Frame, app: &App, area: Rect) {
    let session = short_session(&app.session_id).to_string();
    let approval = app
        .approval_mode
        .clone()
        .unwrap_or_else(|| "unknown".to_string());
    let ghostty = std::env::var("TERM_PROGRAM").as_deref() == Ok("ghostty");
    let hint = if app.current_approval().is_some() {
        "↑/↓ choose · Enter confirm · y/a/n shortcuts".to_string()
    } else if app.user_input.is_some() {
        "↑/↓ choose · type supplement · Enter confirm · Esc back/cancel".to_string()
    } else if !app.mouse_capture {
        "原生选择/复制 · F2 鼠标模式".to_string()
    } else if ghostty {
        "Enter send · 拖拽选择并复制 · 点击块展开 · F2原生选择".to_string()
    } else if app.running {
        let steering = app.steer_pending_count();
        let queued = app.queue_pending_count();
        let mut suffix = String::new();
        if steering > 0 {
            suffix.push_str(&format!(" · ↳ {steering} steer"));
        }
        if queued > 0 {
            suffix.push_str(&format!(" · ⇥ {queued} queue"));
        }
        format!(
            "{} working · Enter steer · Tab queue · Esc interrupt{}",
            SPINNER[app.tick % SPINNER.len()],
            suffix
        )
    } else {
        "Enter send · ↑↓ move · click · F2 native select".to_string()
    };

    let line = Line::from(vec![
        Span::styled("session ", Style::default().dark_gray()),
        Span::styled(session, Style::default().dark_gray()),
        dim_separator(),
        Span::styled("approval ", Style::default().dark_gray()),
        Span::styled(approval.clone(), approval_style(&approval)),
        dim_separator(),
        Span::styled(app.cwd.clone(), Style::default().dark_gray()),
        dim_separator(),
        Span::styled(hint, Style::default().dim()),
    ]);
    frame.render_widget(Paragraph::new(line), area);
}

fn approval_style(mode: &str) -> Style {
    match mode {
        "allow-all" => Style::default().bold().red(),
        "ask" => Style::default().green(),
        _ => Style::default().yellow(),
    }
}

fn format_compact(value: u64) -> String {
    if value < 1_000 {
        return value.to_string();
    }
    // Round to hundredths before choosing the suffix to avoid displaying 1000.00k.
    let value = u128::from(value);
    let hundredths_k = (value + 5) / 10;
    let (hundredths, suffix) = if hundredths_k >= 100_000 {
        ((value + 5_000) / 10_000, 'M')
    } else {
        (hundredths_k, 'k')
    };
    format!("{}.{:02}{suffix}", hundredths / 100, hundredths % 100)
}

fn short_session(session_id: &str) -> &str {
    if session_id.len() >= 8 {
        &session_id[..8]
    } else if session_id.is_empty() {
        "new"
    } else {
        session_id
    }
}

struct RenderedRows {
    lines: Vec<Line<'static>>,
    meta: Vec<crate::markdown::TranscriptLineMeta>,
    blocks: Vec<(String, usize, usize)>,
    copies: Vec<crate::markdown::CopyTarget>,
    links: Vec<crate::markdown::LinkTarget>,
    /// Running tool headers as (line index inside `lines`, tool name).
    shimmer: Vec<(usize, String)>,
}

#[allow(clippy::too_many_arguments)]
fn notification_body_collapsible(text: &str) -> bool {
    text.split_once('\n')
        .map(|(_, body)| {
            let body = body.trim();
            body.chars().count() > 180 || body.lines().count() > 3
        })
        .unwrap_or(false)
}

fn render_transcript_rows(
    rows: &[Row],
    width: usize,
    offset: usize,
    expanded_blocks: &std::collections::HashSet<String>,
    running_tools: &std::collections::HashSet<String>,
    nested_tools: &std::collections::HashSet<String>,
) -> RenderedRows {
    let mut content = Vec::new();
    let mut meta = Vec::new();
    let mut block_spans = Vec::new();
    let mut copy_targets = Vec::new();
    let mut link_targets = Vec::new();
    let mut shimmer_targets: Vec<(usize, String)> = Vec::new();
    let hard_meta = crate::markdown::TranscriptLineMeta::default();

    for row in rows {
        let start = offset + content.len();
        let block_id = row.block_id.clone();
        let expanded = block_id
            .as_ref()
            .is_some_and(|id| expanded_blocks.contains(id));
        let notification_collapsible =
            row.kind == RowKind::Notification && notification_body_collapsible(&row.text);

        match row.kind {
            RowKind::Markdown => {
                let rendered = crate::markdown::render_with_copies(&row.text, width, false);
                for mut target in rendered.copies {
                    target.line += start;
                    copy_targets.push(target);
                }
                for mut target in rendered.links {
                    target.line += start;
                    link_targets.push(target);
                }
                content.extend(rendered.lines);
                meta.extend(rendered.meta);
            }
            RowKind::Reasoning { tokens } => {
                let label = thinking_label(row.duration_ms, tokens, row.text.len());
                let marker = if expanded { "[-]" } else { "[+]" };
                content.push(Line::from(Span::styled(
                    format!("{marker} {label}"),
                    Style::default()
                        .fg(Color::Rgb(34, 211, 238))
                        .bold()
                        .italic(),
                )));
                meta.push(hard_meta);
                if expanded {
                    let markdown_start = start + content.len();
                    let rendered = crate::markdown::render_with_copies(
                        &row.text,
                        width.saturating_sub(REASONING_GUTTER_WIDTH),
                        true,
                    );
                    for mut target in rendered.copies {
                        target.line += markdown_start;
                        target.column = target.column.saturating_add(REASONING_GUTTER_WIDTH);
                        copy_targets.push(target);
                    }
                    for mut target in rendered.links {
                        target.line += markdown_start;
                        target.column = target.column.saturating_add(REASONING_GUTTER_WIDTH);
                        link_targets.push(target);
                    }
                    for line in rendered.lines {
                        content.push(prefix_reasoning_line(line));
                    }
                    meta.extend(rendered.meta);
                }
            }
            RowKind::Tool => {
                let params_expanded = block_id
                    .as_ref()
                    .is_some_and(|id| expanded_blocks.contains(&format!("{id}:params")));
                let result_expanded = block_id
                    .as_ref()
                    .is_some_and(|id| expanded_blocks.contains(&format!("{id}:result")));
                let tool_running = row
                    .block_id
                    .as_ref()
                    .is_some_and(|id| running_tools.contains(id));
                let tool_nested = row
                    .block_id
                    .as_ref()
                    .is_some_and(|id| nested_tools.contains(id));
                let header_index = content.len();
                let (lines, params_span, result_span) = render_tool_row(
                    &row.text,
                    width,
                    params_expanded,
                    result_expanded,
                    tool_nested,
                );
                if tool_running {
                    // The name is the span right after the `⏺` marker. Nested
                    // rows (a subagent called inside run_script) have a `  │ `
                    // prefix inserted at span 0, so a hard-coded index 1 would
                    // shimmer the marker circle instead of the tool name.
                    if let Some(name_idx) = lines.first().and_then(header_name_span_index) {
                        if let Some(name_span) =
                            lines.first().and_then(|line| line.spans.get(name_idx))
                        {
                            shimmer_targets.push((header_index, name_span.content.to_string()));
                        }
                    }
                }
                if let Some(id) = &block_id {
                    if let Some((relative_start, relative_end)) = params_span {
                        block_spans.push((
                            format!("{id}:params"),
                            start + relative_start,
                            start + relative_end,
                        ));
                    }
                    if let Some((relative_start, relative_end)) = result_span {
                        block_spans.push((
                            format!("{id}:result"),
                            start + relative_start,
                            start + relative_end,
                        ));
                    }
                }
                let tool_count = lines.len();
                content.extend(lines);
                meta.extend(vec![hard_meta; tool_count]);
            }
            RowKind::Notification => {
                let mut parts = row.text.splitn(2, '\n');
                let header = parts.next().unwrap_or("");
                let body = parts.next().unwrap_or("").trim();
                let is_expanded = notification_collapsible && expanded;
                let marker = if !notification_collapsible {
                    "  "
                } else if is_expanded {
                    "[-]"
                } else {
                    "[+]"
                };
                content.push(Line::from(vec![
                    Span::styled(format!("{marker} "), Style::default().fg(Color::DarkGray)),
                    Span::styled(
                        header.to_string(),
                        Style::default().fg(Color::Rgb(168, 85, 247)).bold(),
                    ),
                ]));
                meta.push(hard_meta);

                if !body.is_empty() && (!notification_collapsible || is_expanded) {
                    let body_width = width.saturating_sub(2).max(1);
                    for (line, join) in wrap_text_tracked(body, body_width) {
                        content.push(Line::from(Span::styled(
                            format!("  {line}"),
                            Style::default().fg(RESULT_TEXT_COLOR),
                        )));
                        meta.push(crate::markdown::TranscriptLineMeta { join, code: false });
                    }
                }
            }
            RowKind::Plain if row.tone == Tone::User => {
                let user_style = Style::default()
                    .fg(USER_MESSAGE_FG)
                    .bg(USER_MESSAGE_BG)
                    .bold();
                for (line, join) in wrap_text_tracked(&row.text, width) {
                    let used = UnicodeWidthStr::width(line.as_str());
                    let padded = format!("{line}{}", " ".repeat(width.saturating_sub(used)));
                    content.push(Line::from(Span::styled(padded, user_style)));
                    meta.push(crate::markdown::TranscriptLineMeta { join, code: false });
                }
            }
            RowKind::Plain => {
                for (line, join) in wrap_text_tracked(&row.text, width) {
                    content.push(Line::from(Span::styled(line, style_for(row.tone))));
                    meta.push(crate::markdown::TranscriptLineMeta { join, code: false });
                }
            }
        }

        if let Some(id) = block_id {
            if row.kind != RowKind::Tool
                && !(row.kind == RowKind::Notification && !notification_collapsible)
            {
                block_spans.push((id, start, offset + content.len()));
            }
        }
        content.push(Line::from(""));
        meta.push(hard_meta);
    }

    RenderedRows {
        lines: content,
        meta,
        blocks: block_spans,
        copies: copy_targets,
        links: link_targets,
        shimmer: shimmer_targets,
    }
}

fn transcript_fingerprint(app: &App, width: usize, prefix: usize) -> u64 {
    let mut hasher = DefaultHasher::new();
    width.hash(&mut hasher);
    prefix.hash(&mut hasher);
    app.rows.len().hash(&mut hasher);
    for row in &app.rows {
        row.text.hash(&mut hasher);
        row.block_id.hash(&mut hasher);
        row.duration_ms.hash(&mut hasher);
        row.kind.hash(&mut hasher);
        std::mem::discriminant(&row.tone).hash(&mut hasher);
    }
    let mut expanded = app.expanded_blocks.iter().collect::<Vec<_>>();
    expanded.sort();
    expanded.hash(&mut hasher);
    let mut running = app.running_tools.iter().collect::<Vec<_>>();
    running.sort();
    running.hash(&mut hasher);
    let mut nested = app.nested_tools.iter().collect::<Vec<_>>();
    nested.sort();
    nested.hash(&mut hasher);
    // The sweep is repainted per frame on only the visible running tool names, so
    // tick is intentionally absent: the cached transcript (including markdown
    // layout) stays valid across animation frames instead of being rebuilt at a
    // coarse ~3 Hz phase.
    hasher.finish()
}

fn draw_transcript(frame: &mut Frame, app: &mut App, area: Rect) {
    let width = usize::from(area.width.max(1));
    let height = usize::from(area.height.max(1));

    let session_label = short_session(&app.session_id);
    let kitty_active = app.avatar_kitty.is_some();
    let (kitty_cols, kitty_rows) = app
        .avatar_kitty
        .as_ref()
        .map(|asset| (asset.cols as usize, asset.rows as usize))
        .unwrap_or((
            crate::kitty_img::AVATAR_COLS as usize,
            crate::kitty_img::AVATAR_ROWS as usize,
        ));
    let custom_avatar = app.avatar.is_some();
    let avatar_index = app.avatar_frame_index();
    let mut content = if kitty_active {
        // Reserve the cell footprint as blank, unstyled cells so the Kitty PNG
        // overlays cleanly without glyph bleed; facts stay aligned to the right.
        let grid = crate::intro::PixelGrid {
            width: kitty_cols,
            height: kitty_rows * 2,
            pixels: vec![None; kitty_cols * kitty_rows * 2],
        };
        crate::intro::lines_for_grid(
            &grid,
            Some(app.model_display().as_str()),
            session_label,
            &app.cwd,
        )
    } else if let Some(asset) = &app.avatar {
        let index = avatar_index.unwrap_or(0);
        let pixels = asset.colors_at(index);
        let grid = crate::intro::PixelGrid {
            width: asset.width as usize,
            height: asset.height as usize,
            pixels,
        };
        crate::intro::lines_for_grid(
            &grid,
            Some(app.model_display().as_str()),
            session_label,
            &app.cwd,
        )
    } else {
        let header_frame = app.intro_frame().unwrap_or(0);
        crate::intro::lines(
            header_frame,
            Some(app.model_display().as_str()),
            session_label,
            &app.cwd,
        )
    };
    if custom_avatar {
        app.avatar_drawn_frame = avatar_index;
    }
    // Number of rows occupied by the avatar/facts header (before the blank).
    let header_height = content.len();
    content.push(Line::from(""));
    // Intro/header rows and the trailing blank are all hard line breaks.
    let mut content_meta = vec![crate::markdown::TranscriptLineMeta::default(); content.len()];

    app.block_regions.clear();
    app.copy_regions.clear();
    app.link_regions.clear();
    let prefix = content.len();
    let fingerprint = transcript_fingerprint(app, width, prefix);
    let rendered_rows = if app
        .transcript_render_cache
        .as_ref()
        .is_some_and(|cache| cache.fingerprint == fingerprint)
    {
        let cache = app.transcript_render_cache.as_ref().expect("cache checked");
        RenderedRows {
            lines: cache.lines.clone(),
            meta: cache.meta.clone(),
            blocks: cache.blocks.clone(),
            copies: cache.copies.clone(),
            links: cache.links.clone(),
            shimmer: cache.shimmer.clone(),
        }
    } else {
        let rendered = render_transcript_rows(
            &app.rows,
            width,
            prefix,
            &app.expanded_blocks,
            &app.running_tools,
            &app.nested_tools,
        );
        app.transcript_render_cache = Some(TranscriptRenderCache {
            fingerprint,
            lines: rendered.lines.clone(),
            meta: rendered.meta.clone(),
            blocks: rendered.blocks.clone(),
            copies: rendered.copies.clone(),
            links: rendered.links.clone(),
            shimmer: rendered.shimmer.clone(),
        });
        rendered
    };
    let block_spans = rendered_rows.blocks;
    let mut copy_targets = rendered_rows.copies;
    let link_targets = rendered_rows.links;
    content.extend(rendered_rows.lines);
    content_meta.extend(rendered_rows.meta);

    if !app.stream_reasoning.trim().is_empty() {
        let rendered = crate::markdown::render_with_copies(
            &app.stream_reasoning,
            width.saturating_sub(REASONING_GUTTER_WIDTH),
            true,
        );
        let visible_start = rendered.lines.len().saturating_sub(3);
        let mut header = vec![Span::styled(
            "✻ ",
            Style::default().fg(Color::Rgb(34, 211, 238)).bold(),
        )];
        let label = thinking_label(
            app.reasoning_started_at.map(|t| t.elapsed().as_millis()),
            None,
            app.stream_reasoning_bytes,
        );
        header.extend(shimmer_text(
            &format!("{label} ..."),
            app.tick,
            (34, 211, 238),
            true,
        ));
        content.push(Line::from(header));
        content_meta.push(crate::markdown::TranscriptLineMeta::default());
        let reasoning_start = content.len();
        for mut target in rendered.copies {
            if target.line >= visible_start {
                target.line = reasoning_start + target.line - visible_start;
                target.column = target.column.saturating_add(REASONING_GUTTER_WIDTH);
                copy_targets.push(target);
            }
        }
        let tail_meta: Vec<_> = rendered
            .meta
            .iter()
            .skip(visible_start)
            .take(3)
            .copied()
            .collect();
        for (line, meta) in rendered
            .lines
            .into_iter()
            .skip(visible_start)
            .take(3)
            .zip(tail_meta)
        {
            content.push(prefix_reasoning_line(line));
            content_meta.push(meta);
        }
    }
    if !app.stream_text.is_empty() {
        let stream_start = content.len();
        let rendered = crate::markdown::render_with_copies(&app.stream_text, width, false);
        for mut target in rendered.copies {
            target.line += stream_start;
            copy_targets.push(target);
        }
        content.extend(rendered.lines);
        content_meta.extend(rendered.meta);
    }

    apply_copy_feedback(&mut content, &copy_targets, app.copy_feedback);
    app.backlog = clamp_backlog(app.backlog, content.len(), height);
    let range = visible_window(content.len(), height, app.backlog);
    // The avatar is only worth animating/repainting while its header rows are
    // inside the visible window (it scrolls away as the transcript grows).
    app.avatar_visible = range.start < header_height;
    // Kitty image anchors to the header top-left only while the very first
    // header row is in the window; once the transcript scrolls the avatar away,
    // the run loop deletes the placement.
    if app.avatar_kitty.is_some() {
        app.kitty_rect = if range.start == 0 {
            Some((area.x, area.y, kitty_cols as u16, kitty_rows as u16))
        } else {
            None
        };
    }
    app.transcript_origin_x = area.x;
    app.transcript_origin_y = area.y;
    app.transcript_rect = area;
    app.transcript_window_start = range.start;
    app.transcript_lines = content
        .iter()
        .map(|line| {
            let text: String = line
                .spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect();
            text.trim_end().to_string()
        })
        .collect();
    debug_assert_eq!(app.transcript_lines.len(), content_meta.len());
    app.transcript_meta = content_meta;

    for (id, start, end) in block_spans {
        let visible_start = start.max(range.start);
        let visible_end = end.min(range.end);
        if visible_start < visible_end {
            app.block_regions.push(crate::model::BlockRegion {
                id,
                y: area.y.saturating_add((visible_start - range.start) as u16),
                height: (visible_end - visible_start) as u16,
            });
        }
    }

    record_copy_regions(app, copy_targets, &range, area);
    record_link_regions(app, link_targets, &range, area);

    let mut visible_content = content[range.clone()].to_vec();
    apply_tool_shimmer(
        &mut visible_content,
        range.start,
        prefix,
        &rendered_rows.shimmer,
        app.tick,
    );
    frame.render_widget(Paragraph::new(visible_content), area);
    paint_transcript_selection(frame, app, area, &range);
}

fn apply_copy_feedback(
    content: &mut [Line<'static>],
    targets: &[crate::markdown::CopyTarget],
    feedback: Option<crate::model::CopyFeedback>,
) {
    let Some(feedback) = feedback else {
        return;
    };
    if feedback.expires_at <= Instant::now() {
        return;
    }
    for target in targets {
        if target.source_id != feedback.source_id {
            continue;
        }
        if let Some(line) = content.get_mut(target.line) {
            crate::markdown::show_copied_feedback(line);
        }
    }
}

fn prefix_reasoning_line(mut line: Line<'static>) -> Line<'static> {
    line.spans.insert(
        0,
        Span::styled(
            REASONING_GUTTER,
            Style::default().fg(REASONING_GUTTER_COLOR),
        ),
    );
    line
}

fn record_copy_regions(
    app: &mut App,
    targets: impl IntoIterator<Item = crate::markdown::CopyTarget>,
    range: &std::ops::Range<usize>,
    area: Rect,
) {
    let feedback = app
        .copy_feedback
        .filter(|feedback| feedback.expires_at > Instant::now());
    for target in targets {
        if target.line < range.start || target.line >= range.end {
            continue;
        }
        let copied = feedback.is_some_and(|feedback| feedback.source_id == target.source_id);
        let extra = if copied {
            crate::markdown::copy_feedback_extra_width()
        } else {
            0
        };
        app.copy_regions.push(crate::model::CopyRegion {
            source_id: target.source_id,
            x: area
                .x
                .saturating_add(target.column.saturating_sub(extra) as u16),
            y: area.y.saturating_add((target.line - range.start) as u16),
            width: (target.width + extra) as u16,
            text: target.source,
        });
    }
}

fn record_link_regions(
    app: &mut App,
    targets: impl IntoIterator<Item = crate::markdown::LinkTarget>,
    range: &std::ops::Range<usize>,
    area: Rect,
) {
    for target in targets {
        if target.line < range.start || target.line >= range.end {
            continue;
        }
        app.link_regions.push(crate::model::LinkRegion {
            x: area.x.saturating_add(target.column as u16),
            y: area.y.saturating_add((target.line - range.start) as u16),
            width: target.width as u16,
            url: target.url,
        });
    }
}

#[allow(clippy::needless_range_loop)]
fn paint_transcript_selection(
    frame: &mut Frame,
    app: &App,
    area: Rect,
    window: &std::ops::Range<usize>,
) {
    let Some((anchor, head)) = app
        .transcript_selection_anchor
        .zip(app.transcript_selection_head)
    else {
        return;
    };
    let (start, end) = if anchor <= head {
        (anchor, head)
    } else {
        (head, anchor)
    };
    let buffer = frame.buffer_mut();
    for line_index in start.0..=end.0.min(app.transcript_lines.len().saturating_sub(1)) {
        let Some(screen_row) =
            u16::try_from(line_index.checked_sub(window.start).unwrap_or(usize::MAX)).ok()
        else {
            continue;
        };
        if screen_row >= area.height {
            continue;
        }
        let y = area.y.saturating_add(screen_row);
        let line = &app.transcript_lines[line_index];
        // Mouse columns are terminal cells, not characters. Wide glyphs (CJK,
        // emoji) occupy two cells, so bounding the fill by `chars().count()`
        // leaves the back half of wide lines unpainted. Use display width and
        // touch every cell, including the second cell of wide glyphs.
        let line_width = UnicodeWidthStr::width(line.as_str()) as u16;
        let x_start = if line_index == start.0 {
            align_selection_start_to_glyph(line, start.1)
        } else {
            0
        };
        let x_end = if line_index == end.0 {
            end.1
        } else {
            line_width
        };
        for x in x_start..x_end {
            let cell_x = area.x.saturating_add(x);
            if cell_x >= area.right() {
                break;
            }
            if let Some(cell) = buffer.cell_mut(Position { x: cell_x, y }) {
                cell.set_bg(Color::Blue);
                cell.set_fg(Color::White);
            }
        }
    }
}

/// Rounds a selection-start cell column down to the leading cell of the glyph
/// it lands on. Clicking the second cell of a wide glyph must highlight the
/// whole glyph, matching the character-inclusive copy mapping.
fn align_selection_start_to_glyph(line: &str, column: u16) -> u16 {
    let target = usize::from(column);
    let mut cell = 0usize;
    for ch in line.chars() {
        let width = UnicodeWidthChar::width(ch).unwrap_or(0);
        if target < cell.saturating_add(width) {
            return u16::try_from(cell).unwrap_or(u16::MAX);
        }
        cell = cell.saturating_add(width);
    }
    column
}

fn shimmer_tool_name(name: &str, tick: usize) -> Vec<Span<'static>> {
    shimmer_text(name, tick, (192, 132, 252), true)
}

/// Index of the tool-name span in a header line: immediately after the `⏺`
/// marker. Works for both `[⏺, name]` and nested `[│prefix, ⏺, name]`.
fn header_name_span_index(line: &Line<'static>) -> Option<usize> {
    let marker = line
        .spans
        .iter()
        .position(|span| span.content.contains('⏺'))?;
    Some(marker + 1)
}

/// Repaint the sweep on running tool names in the visible slice only.
///
/// `targets` are `(line index inside the rendered rows, name)`. The cached
/// transcript keeps a static name span, so the expensive layout/markdown render
/// stays tick-independent; this per-frame pass touches just the few running
/// tools that are actually on screen and gives a smooth full-rate sweep.
fn apply_tool_shimmer(
    visible: &mut [Line<'static>],
    range_start: usize,
    prefix: usize,
    targets: &[(usize, String)],
    tick: usize,
) {
    for (rel_index, name) in targets {
        let absolute = prefix + rel_index;
        if absolute < range_start {
            continue;
        }
        let local = absolute - range_start;
        let Some(line) = visible.get_mut(local) else {
            continue;
        };
        // Locate the name after the marker (nested rows have a leading │ span).
        let Some(name_idx) = header_name_span_index(line) else {
            continue;
        };
        let shimmer = shimmer_tool_name(name, tick);
        line.spans.splice(name_idx..name_idx + 1, shimmer);
    }
}

/// Largest allowed change of the highlight intensity at one glyph between
/// two 60 ms frames. The color delta is roughly
/// `speed / ramp * (255 - base)`; bounding this is what keeps the sweep from
/// strobing (the previous 0.8 cell/tick step over a 2.2 cell ramp jumped a
/// channel by ~90 in a single frame).
const SHIMMER_MAX_INTENSITY_STEP: f32 = 0.1;
/// Minimum soft-ramp half-width in cells, so short tool names get a crisp
/// band rather than the whole word lighting at once.
const SHIMMER_RAMP_MIN: f32 = 2.6;

/// Motion parameters for a run of `char_count` glyphs:
/// `(cells per tick, ramp half-width in cells, end margin in cells)`.
///
/// Speed grows gently with length so a long plan line keeps a bounded sweep
/// period, while the ramp widens proportionally so the per-frame color step
/// stays below `SHIMMER_MAX_INTENSITY_STEP` at every length.
fn shimmer_params(char_count: usize) -> (f32, f32, f32) {
    let count = char_count.max(1) as f32;
    let speed = (0.24 + count * 0.012).clamp(0.24, 0.8);
    let ramp = (speed / SHIMMER_MAX_INTENSITY_STEP).max(SHIMMER_RAMP_MIN);
    // The margin exceeds the ramp plus one step, so the frames on both sides
    // of the loop seam are fully unlit and the wrap never flashes.
    let margin = ramp + 1.0;
    (speed, ramp, margin)
}

/// Ticks needed for one highlight sweep across `char_count` glyphs. The cycle
/// grows with the text length so a long plan line is sampled smoothly instead
/// of being compressed into a fixed window (which made the peak skip cells).
fn shimmer_cycle_ticks(char_count: usize) -> usize {
    let (speed, _, margin) = shimmer_params(char_count);
    let travel = (char_count as f32 - 1.0).max(0.0) + 2.0 * margin;
    (travel / speed).ceil().max(1.0) as usize
}

/// Center column of the highlight at `tick` for a run of `char_count` glyphs.
fn shimmer_position(char_count: usize, tick: usize) -> f32 {
    let (speed, _, margin) = shimmer_params(char_count);
    let cycle = shimmer_cycle_ticks(char_count);
    -margin + (tick % cycle) as f32 * speed
}

fn shimmer_text(text: &str, tick: usize, base: (u8, u8, u8), bold: bool) -> Vec<Span<'static>> {
    let chars = text.chars().collect::<Vec<_>>();
    let (_, ramp, _) = shimmer_params(chars.len());
    let position = shimmer_position(chars.len(), tick);
    chars
        .iter()
        .enumerate()
        .map(|(index, ch)| {
            let distance = (index as f32 - position).abs();
            let intensity = (1.0 - distance / ramp).clamp(0.0, 1.0);
            let color = Color::Rgb(
                (base.0 as f32 + (255.0 - base.0 as f32) * intensity) as u8,
                (base.1 as f32 + (255.0 - base.1 as f32) * intensity) as u8,
                (base.2 as f32 + (255.0 - base.2 as f32) * intensity) as u8,
            );
            let style = if bold {
                Style::default().bold().fg(color)
            } else {
                Style::default().italic().fg(color)
            };
            Span::styled(ch.to_string(), style)
        })
        .collect()
}

#[allow(clippy::type_complexity)]
fn render_tool_row(
    text: &str,
    width: usize,
    params_expanded: bool,
    result_expanded: bool,
    nested: bool,
) -> (
    Vec<Line<'static>>,
    Option<(usize, usize)>,
    Option<(usize, usize)>,
) {
    let mut raw_lines = text.lines();
    let first = raw_lines.next().unwrap_or_default();
    let header = first.trim_start().trim_start_matches('⏺').trim();
    let (name, args) = match header.split_once(' ') {
        Some((name, args)) => (name, args),
        None => (header, ""),
    };

    let mut approval_lines = Vec::new();
    let mut result_lines = Vec::new();
    for line in raw_lines {
        let trimmed = line.trim_start_matches('⎿').trim();
        if trimmed.starts_with("allowed ")
            || trimmed.starts_with("denied ")
            || trimmed.starts_with("expired ")
        {
            approval_lines.push(trimmed.to_string());
        } else {
            result_lines.push(line.to_string());
        }
    }

    let mut title_spans = vec![Span::styled("⏺ ", Style::default().magenta())];
    // Static base name. Callers repaint the running name with the per-frame
    // sweep via apply_tool_shimmer, keeping the cached transcript tick-free.
    title_spans.push(Span::styled(
        name.to_string(),
        Style::default().bold().magenta(),
    ));
    if let Some(approval) = approval_lines.first() {
        title_spans.push(Span::styled(
            format!("  · {approval}"),
            Style::default().fg(Color::Rgb(100, 116, 139)).italic(),
        ));
    }
    let mut rendered = vec![Line::from(title_spans)];

    let params_span = if args.is_empty() {
        None
    } else {
        let params_start = rendered.len();
        let marker = if params_expanded { "[-]" } else { "[+]" };
        let prefix = format!("  {marker} params ");
        let indent = "             ";
        let content_width = width.saturating_sub(if nested { 4 } else { 0 });
        let arg_width = content_width.saturating_sub(prefix.chars().count()).max(20);
        let arg_lines = wrap_text(args, arg_width);
        let visible_arg_lines = if params_expanded {
            arg_lines
        } else {
            arg_lines.into_iter().take(1).collect::<Vec<_>>()
        };
        for (index, arg_line) in visible_arg_lines.iter().enumerate() {
            let mut spans = if index == 0 {
                vec![
                    Span::styled("  ", Style::default()),
                    Span::styled(marker, Style::default().dark_gray()),
                    Span::styled(" params ", Style::default().fg(Color::Cyan).bold()),
                ]
            } else {
                vec![Span::styled(indent, Style::default())]
            };
            spans.push(Span::styled(arg_line.clone(), RESULT_TEXT_STYLE));
            rendered.push(Line::from(spans));
        }
        Some((params_start, rendered.len()))
    };

    let result_span = if result_lines.is_empty() {
        None
    } else {
        let start = rendered.len();
        let result_text = result_lines.join("\n");
        let result_indent = "      ";
        let wrapped = wrap_text(
            &result_text,
            width
                .saturating_sub(if nested { 4 } else { 0 })
                .saturating_sub(13),
        );
        let marker = if result_expanded { "[-]" } else { "[+]" };
        let visible: Box<dyn Iterator<Item = &String>> = if result_expanded {
            Box::new(wrapped.iter())
        } else {
            Box::new(wrapped.iter().take(1))
        };
        let result_is_ok = result_lines
            .first()
            .is_some_and(|line| line.contains(" ok "));
        for (index, line) in visible.enumerate() {
            let line_text = line.trim_start_matches('⎿').trim().to_string();
            let prefix = if index == 0 {
                format!("  {marker} ")
            } else {
                result_indent.to_string()
            };
            let mut spans = vec![Span::styled(prefix, Style::default().dark_gray())];
            if index == 0 {
                if let Some((status, rest)) = line_text.split_once(' ') {
                    spans.push(Span::styled(
                        format!("{status} "),
                        if result_is_ok {
                            Style::default().green().bold()
                        } else {
                            Style::default().red().bold()
                        },
                    ));
                    spans.push(Span::styled(rest.to_string(), RESULT_TEXT_STYLE));
                } else {
                    spans.push(Span::styled(line_text, RESULT_TEXT_STYLE));
                }
            } else {
                spans.push(Span::styled(line_text, RESULT_TEXT_STYLE));
            }
            rendered.push(Line::from(spans));
        }
        Some((start, rendered.len()))
    };

    if nested {
        for line in &mut rendered {
            line.spans.insert(
                0,
                Span::styled("  │ ", Style::default().fg(Color::Rgb(71, 85, 105))),
            );
        }
    }

    (rendered, params_span, result_span)
}

/// Streaming deltas carry text, not metered usage. Estimate only the visible
/// summary (roughly four UTF-8 bytes per token) until the provider reports it.
fn thinking_label(duration_ms: Option<u128>, reported: Option<u64>, bytes: usize) -> String {
    let count = reported.unwrap_or_else(|| bytes.div_ceil(4) as u64);
    let prefix = if reported.is_some() { "" } else { "≈" };
    let digits = format_compact(count);
    let unit = if count == 1 { "token" } else { "tokens" };
    format!(
        "Thinking for {} · {prefix}{digits} {unit}",
        format_duration(duration_ms)
    )
}

fn format_duration(duration_ms: Option<u128>) -> String {
    let Some(ms) = duration_ms else {
        return "…".to_string();
    };

    // Round to tenths first so a value like 59.96s changes directly to 01m00s
    // instead of briefly rendering "60.0s" in the seconds-only format.
    let tenths = (ms + 50) / 100;
    if tenths < 600 {
        return format!("{}.{}s", tenths / 10, tenths % 10);
    }

    let total_seconds = (ms + 500) / 1_000;
    let seconds = (total_seconds % 60) as u64;
    let total_minutes = total_seconds / 60;
    let minutes = (total_minutes % 60) as u64;
    let total_hours = total_minutes / 60;

    if total_hours == 0 {
        return format!("{total_minutes:02}m{seconds:02}s");
    }

    let hours = (total_hours % 24) as u64;
    let days = total_hours / 24;
    if days == 0 {
        return format!("{total_hours:02}h{minutes:02}m{seconds:02}s");
    }

    format!("{days:02}d{hours:02}h{minutes:02}m{seconds:02}s")
}

fn draw_approval(frame: &mut Frame, app: &App, area: Rect) {
    let Some(approval) = app.current_approval() else {
        return;
    };
    let inner_width = usize::from(area.width.saturating_sub(2));
    let mut lines = Vec::new();
    lines.push(Line::from(Span::styled(
        "需要授权 / Approval required",
        Style::default().bold().fg(Color::Yellow),
    )));
    for title in wrap_text(&approval.title, inner_width).into_iter().take(2) {
        lines.push(Line::from(Span::raw(title)));
    }
    if let Some(reason) = &approval.guard_reason {
        let guard_text = format!("⚠ {reason}");
        for line in wrap_text(&guard_text, inner_width).into_iter().take(3) {
            lines.push(Line::from(Span::styled(
                line,
                Style::default().fg(Color::Red).bold(),
            )));
        }
    }
    lines.push(Line::from(""));

    for (index, (_, _, label)) in APPROVAL_CHOICES.iter().enumerate() {
        let active = index == app.approval_selected;
        let marker = if active { "❯" } else { " " };
        let style = if active {
            Style::default().bg(Color::Blue).fg(Color::White).bold()
        } else {
            Style::default()
        };
        lines.push(Line::from(Span::styled(
            format!("{marker} {}. {label}", index + 1),
            style,
        )));
    }
    lines.push(Line::from(Span::styled(
        "↑/↓ choose · Enter confirm · y/a/n · Esc deny",
        Style::default().dark_gray(),
    )));

    let waiting = app.approvals.len().saturating_sub(1);
    let title = if waiting > 0 {
        format!(" Permission · {waiting} more waiting ")
    } else {
        " Permission ".to_string()
    };
    frame.render_widget(
        Paragraph::new(lines)
            .wrap(ratatui::widgets::Wrap { trim: false })
            .block(
                Block::bordered()
                    .title(title)
                    .border_style(Style::default().fg(Color::Yellow)),
            ),
        area,
    );
}

fn draw_allow_all_confirm(frame: &mut Frame, app: &App) {
    let area = frame.area();
    let width = area.width.saturating_sub(10).clamp(44, 80);
    let height = 20_u16.min(area.height);
    let x = area.x + area.width.saturating_sub(width) / 2;
    let y = area.y + area.height.saturating_sub(height) / 3;
    let modal = Rect::new(x, y, width, height);
    frame.render_widget(ratatui::widgets::Clear, modal);

    let inner_width = usize::from(modal.width.saturating_sub(2));
    let mut lines = vec![
        Line::from(Span::styled(
            "Enable allow-all (yolo) mode?",
            Style::default().bold().fg(Color::Red),
        )),
        Line::from(""),
    ];
    let body = "No prompts. Choose the isolation level (both keep the critical-path rm guard).";
    for line in wrap_text(body, inner_width).into_iter().take(2) {
        lines.push(Line::from(Span::raw(line)));
    }
    lines.push(Line::from(""));

    let options = [
        (
            "Sandboxed (recommended)",
            "shell OS sandbox + file root confined to workspace; network off",
        ),
        (
            "Full access",
            "whole disk/network as this user, no sandbox (Claude bare-metal yolo)",
        ),
    ];
    for (index, (label, detail)) in options.iter().enumerate() {
        let active = app.allow_all_confirm_selection == index;
        let marker = if active { "❯" } else { " " };
        let style = if active {
            Style::default().bg(Color::Blue).fg(Color::White).bold()
        } else {
            Style::default()
        };
        lines.push(Line::from(Span::styled(
            format!("{marker} {}. {label}", index + 1),
            style,
        )));
        for line in wrap_text(detail, inner_width.saturating_sub(4))
            .into_iter()
            .take(2)
        {
            lines.push(Line::from(Span::styled(
                format!("    {line}"),
                Style::default().dark_gray(),
            )));
        }
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "↑/↓ choose · Enter confirm · s sandboxed · f full · n cancel",
        Style::default().bold(),
    )));

    let block = Block::bordered()
        .title(" Allow-all confirmation ")
        .border_style(Style::default().fg(Color::Red));
    frame.render_widget(
        Paragraph::new(lines)
            .wrap(ratatui::widgets::Wrap { trim: false })
            .block(block),
        modal,
    );
}

fn build_user_input_lines(
    state: &crate::model::UserInputState,
    inner_width: usize,
) -> Vec<Line<'static>> {
    let mut lines: Vec<Line<'static>> = Vec::new();
    for line in wrap_text(&state.question, inner_width) {
        lines.push(Line::from(Span::styled(line, Style::default().bold())));
    }
    lines.push(Line::from(""));

    for (index, option) in state.options.iter().enumerate() {
        let active = !state.composing && index == state.selected;
        let marker = if active { "❯" } else { " " };
        let style = if active {
            Style::default().bg(Color::Blue).fg(Color::White).bold()
        } else {
            Style::default()
        };
        lines.push(Line::from(Span::styled(
            format!("{marker} {}. {}", index + 1, option.label),
            style,
        )));
        if let Some(description) = &option.description {
            for detail in wrap_text(description, inner_width.saturating_sub(5)) {
                lines.push(Line::from(Span::styled(
                    format!("     {detail}"),
                    Style::default().dark_gray(),
                )));
            }
        }
    }

    if state.allow_supplement {
        let index = state.options.len();
        let active = state.selected == index;
        let marker = if active { "❯" } else { " " };
        let style = if active {
            Style::default().bg(Color::Blue).fg(Color::White).bold()
        } else {
            Style::default()
        };
        lines.push(Line::from(Span::styled(
            format!("{marker} {}. 补充说明 / Type a custom answer", index + 1),
            style,
        )));
    }

    let composer = if state.composing {
        let chars = state.draft.chars().collect::<Vec<_>>();
        let cursor = state.draft_cursor.min(chars.len());
        let before = chars[..cursor].iter().collect::<String>();
        let at_cursor = chars.get(cursor).copied().unwrap_or(' ');
        let after = chars[cursor.min(chars.len())..].iter().collect::<String>();
        Line::from(vec![
            Span::styled("  ❯ ", Style::default().cyan()),
            Span::raw(before),
            Span::styled(
                at_cursor.to_string(),
                Style::default().bg(Color::White).fg(Color::Black),
            ),
            Span::raw(after),
        ])
    } else {
        Line::from(Span::styled(
            "  ❯ Just start typing to add details…",
            Style::default().dark_gray(),
        ))
    };
    lines.push(composer);
    lines.push(Line::from(Span::styled(
        if state.composing {
            "  Enter submit · Shift+Enter newline · Esc back"
        } else {
            "  ↑/↓ choose · 1-9 select · Enter confirm · type to supplement · Esc cancel"
        },
        Style::default().dark_gray(),
    )));
    lines
}

/// Total terminal rows the ask_human block needs at `width`, including its
/// border. Long unwrapped option/hint rows are estimated with the same
/// width-aware wrapping the Paragraph applies.
fn user_input_desired_height(state: &crate::model::UserInputState, width: u16) -> u16 {
    let inner_width = usize::from(width.saturating_sub(2)).max(1);
    let lines = build_user_input_lines(state, inner_width);
    let content_rows = lines
        .iter()
        .map(|line| {
            let text: String = line
                .spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect();
            wrap_text(&text, inner_width).len().max(1)
        })
        .sum::<usize>();
    u16::try_from(content_rows + 2).unwrap_or(u16::MAX)
}

/// Renders ask_human inside its own layout slot. Unlike the old floating
/// popup, the slot is reserved by the vertical layout so the transcript is
/// compressed instead of covered.
fn draw_user_input(frame: &mut Frame, app: &App, area: Rect) {
    let Some(state) = &app.user_input else { return };
    if area.height == 0 || area.width == 0 {
        return;
    }
    let inner_width = usize::from(area.width.saturating_sub(2));
    let lines = build_user_input_lines(state, inner_width);

    let title = state
        .header
        .as_deref()
        .map(|header| format!(" ask_human · {header} "))
        .unwrap_or_else(|| " ask_human ".to_string());
    let block = Block::bordered()
        .title(title)
        .border_style(Style::default().yellow());
    frame.render_widget(
        Paragraph::new(lines)
            .wrap(ratatui::widgets::Wrap { trim: false })
            .block(block),
        area,
    );
}

#[derive(Debug)]
struct WrappedInputLine {
    start: usize,
    end: usize,
    #[allow(dead_code)]
    text: String,
}

#[derive(Debug)]
struct InputLayout {
    lines: Vec<WrappedInputLine>,
    cursor_line: usize,
    #[allow(dead_code)]
    cursor_col: usize,
}

const COMPOSER_PROMPT_WIDTH: usize = 2;
const COMPOSER_INDENT_WIDTH: usize = 2;

/// Wraps the single logical editor string into visual terminal rows. Explicit newlines are
/// preserved; long rows wrap by display width, including CJK and wide emoji cells.
fn wrap_input(input: &str, cursor_char: usize, width: usize) -> InputLayout {
    let mut lines = Vec::new();
    let mut char_offset = 0usize;

    for (logical_index, logical_line) in input.split('\n').enumerate() {
        let chars = logical_line.chars().collect::<Vec<_>>();
        let first_width = if logical_index == 0 {
            width.saturating_sub(COMPOSER_PROMPT_WIDTH)
        } else {
            width.saturating_sub(COMPOSER_INDENT_WIDTH)
        }
        .max(1);
        let continuation_width = width.saturating_sub(COMPOSER_INDENT_WIDTH).max(1);

        let mut segment_start = 0usize;
        let mut used_width = 0usize;
        let mut segment_width = first_width;

        for (index, ch) in chars.iter().enumerate() {
            let char_width = ch.width().unwrap_or(0);
            if used_width > 0 && used_width + char_width > segment_width {
                lines.push(WrappedInputLine {
                    start: char_offset + segment_start,
                    end: char_offset + index,
                    text: chars[segment_start..index].iter().collect(),
                });
                segment_start = index;
                used_width = 0;
                segment_width = continuation_width;
            }
            used_width += char_width;
        }

        lines.push(WrappedInputLine {
            start: char_offset + segment_start,
            end: char_offset + chars.len(),
            text: chars[segment_start..].iter().collect(),
        });
        char_offset += chars.len() + 1; // include the explicit '\n'
    }

    if lines.is_empty() {
        lines.push(WrappedInputLine {
            start: 0,
            end: 0,
            text: String::new(),
        });
    }

    let cursor = cursor_char.min(input.chars().count());
    let cursor_line = lines
        .iter()
        .rposition(|line| cursor >= line.start && cursor <= line.end)
        .unwrap_or(lines.len().saturating_sub(1));
    let active = &lines[cursor_line];
    let cursor_offset = cursor
        .clamp(active.start, active.end)
        .saturating_sub(active.start);
    let cursor_col = input
        .chars()
        .skip(active.start)
        .take(cursor_offset)
        .map(|ch| ch.width().unwrap_or(0))
        .sum();

    InputLayout {
        lines,
        cursor_line,
        cursor_col,
    }
}

fn draw_composer(frame: &mut Frame, app: &mut App, area: Rect) {
    let inner_width = area.width.saturating_sub(COMPOSER_PAD_X * 2).max(1);
    let layout = wrap_input(&app.input, app.cursor, usize::from(inner_width));
    let content_height = area.height.saturating_sub(2).max(1);
    let visible_height = usize::from(content_height).min(3);
    let max_scroll = layout.lines.len().saturating_sub(visible_height);
    let scroll = layout
        .cursor_line
        .saturating_sub(visible_height.saturating_sub(1))
        .min(max_scroll);
    let end_line = (scroll + visible_height).min(layout.lines.len());

    app.composer_x = area.x + COMPOSER_PAD_X;
    app.composer_y = area.y + 1;
    app.composer_width = inner_width;
    app.composer_scroll = scroll;
    app.composer_cursor_line = layout.cursor_line;
    app.composer_line_bounds = layout
        .lines
        .iter()
        .map(|line| (line.start, line.end))
        .collect();

    frame.render_widget(
        Block::default().style(Style::default().bg(COMPOSER_BG)),
        area,
    );

    let selection = app.selection_anchor.map(|anchor| {
        if anchor <= app.cursor {
            (anchor, app.cursor)
        } else {
            (app.cursor, anchor)
        }
    });

    let command_token_len = if app.input.starts_with('/') {
        app.input
            .chars()
            .take_while(|ch| !ch.is_whitespace())
            .count()
    } else {
        0
    };
    let command_name = app
        .input
        .chars()
        .skip(1)
        .take_while(|ch| !ch.is_whitespace())
        .collect::<String>();
    let slash_confirmed =
        app.confirmed_command.as_deref() == Some(command_name.as_str()) && !command_name.is_empty();

    for (row, line_index) in (scroll..end_line).enumerate() {
        let line = &layout.lines[line_index];
        let prefix = if line_index == 0 { "❯ " } else { "  " };
        let mut spans = vec![Span::styled(
            prefix,
            Style::default().fg(Color::Cyan).bold().bg(COMPOSER_BG),
        )];

        for (offset, ch) in app
            .input
            .chars()
            .skip(line.start)
            .take(line.end - line.start)
            .enumerate()
        {
            let char_index = line.start + offset;
            let selected =
                selection.is_some_and(|(start, end)| char_index >= start && char_index < end);
            if slash_confirmed && char_index == 0 && ch == '/' {
                continue;
            }
            let is_command_token = char_index < command_token_len;
            let style = if selected {
                Style::default().fg(Color::White).bg(Color::Blue)
            } else if is_command_token {
                Style::default().fg(Color::Cyan).bg(COMPOSER_BG).bold()
            } else {
                Style::default().bg(COMPOSER_BG)
            };
            spans.push(Span::styled(ch.to_string(), style));
        }

        let paragraph = Paragraph::new(Line::from(spans));
        let row_area = Rect {
            x: area.x + COMPOSER_PAD_X,
            y: area.y + 1 + u16::try_from(row).unwrap_or(u16::MAX),
            width: inner_width,
            height: 1,
        };
        frame.render_widget(paragraph, row_area);
    }

    // Position the real terminal cursor at the insertion point. Terminal IME
    // candidate windows use this coordinate, which is essential for CJK input.
    let cursor_row = layout.cursor_line.saturating_sub(scroll);
    // A confirmed slash command hides its leading '/' on the FIRST visual row
    // only, so that row's caret column is one cell left of the raw wrap column.
    // Continuation rows never contain the '/', so applying the same correction
    // there would pull the caret one cell onto the last glyph after wrapping.
    let hidden_slash_columns = if slash_confirmed && layout.cursor_line == 0 && app.cursor > 0 {
        1
    } else {
        0
    };
    let cursor_col =
        u16::try_from(layout.cursor_col.saturating_sub(hidden_slash_columns)).unwrap_or(u16::MAX);
    let cursor_x = area
        .x
        .saturating_add(COMPOSER_PAD_X)
        .saturating_add(2)
        .saturating_add(cursor_col);
    let cursor_y = area
        .y
        .saturating_add(1)
        .saturating_add(u16::try_from(cursor_row).unwrap_or(u16::MAX));
    // The hardware cursor is the visible blinking block caret and the CJK IME
    // anchor. CoalescedCursorBackend writes the diff and this final MoveTo in a
    // single flush (and ratatui's per-frame Show is suppressed), so the cursor
    // never lingers on a shimmer cell across a flush boundary.
    frame.set_cursor_position((cursor_x, cursor_y));
    app.cursor_pos = Some((cursor_x, cursor_y));
}

fn style_for(tone: Tone) -> Style {
    match tone {
        Tone::Normal => Style::new(),
        Tone::User => Style::new().cyan().bold(),
        Tone::Dim => Style::new().dark_gray().italic(),
        Tone::Tool => Style::new().magenta(),
        Tone::Ok => Style::new().green(),
        Tone::Error => Style::new().red(),
        Tone::Warn => Style::new().yellow(),
        Tone::Steer => Style::new().cyan().bold(),
        Tone::Notification => Style::new().magenta(),
    }
}

fn wrap_text(text: &str, width: usize) -> Vec<String> {
    wrap_text_tracked(text, width)
        .into_iter()
        .map(|(line, _join)| line)
        .collect()
}

/// Like [`wrap_text`], but records how each produced line joins the next one
/// for copy reconstruction. The transcript stores lines `trim_end()`ed, so a
/// separating space that lands at the end of a wrapped fragment is lost and
/// must be re-added (`SoftSpace`); a space carried as the next fragment's
/// leading cell survives trimming and needs no separator (`SoftGlue`).
fn wrap_text_tracked(text: &str, width: usize) -> Vec<(String, crate::markdown::LineJoin)> {
    if width == 0 {
        return vec![(String::new(), crate::markdown::LineJoin::Hard)];
    }
    let mut result = Vec::new();
    for raw_line in text.split('\n') {
        let mut line = String::new();
        let mut line_width = 0usize;
        for ch in raw_line.chars() {
            let char_width = ch.width().unwrap_or(0);
            if line_width + char_width > width && !line.is_empty() {
                let join = if ch.is_whitespace() {
                    // The overflowing space starts the next fragment and survives
                    // as its leading cell.
                    crate::markdown::LineJoin::SoftGlue
                } else if line.ends_with(char::is_whitespace) {
                    // The separating space fit at the end of this fragment and
                    // is removed by `trim_end()` when building transcript lines.
                    crate::markdown::LineJoin::SoftSpace
                } else {
                    // Mid-word or CJK character break: no separator.
                    crate::markdown::LineJoin::SoftGlue
                };
                result.push((std::mem::take(&mut line), join));
                line_width = 0;
            }
            line.push(ch);
            line_width += char_width;
        }
        result.push((line, crate::markdown::LineJoin::Hard));
    }
    result
}

/// Computes the visible transcript range while preventing over-scroll.
///
/// `backlog` counts lines held back from the latest line. It only has meaning when the content is
/// taller than the viewport; short content must always show its first line (the pixel header).
fn clamp_backlog(backlog: usize, line_count: usize, height: usize) -> usize {
    backlog.min(line_count.saturating_sub(height))
}

fn visible_window(line_count: usize, height: usize, backlog: usize) -> std::ops::Range<usize> {
    let backlog = clamp_backlog(backlog, line_count, height);
    let end = line_count.saturating_sub(backlog);
    let start = end.saturating_sub(height);
    start..end
}

#[cfg(test)]
mod tests {
    use super::{visible_window, wrap_input};
    use crate::model::{Row, RowKind};

    #[test]
    fn short_content_cannot_scroll_away_header() {
        assert_eq!(visible_window(8, 40, 0), 0..8);
        assert_eq!(visible_window(8, 40, 3), 0..8);
        assert_eq!(visible_window(8, 40, 5_000), 0..8);
    }

    #[test]
    fn formats_reasoning_duration_as_adaptive_units() {
        assert_eq!(super::format_duration(Some(0)), "0.0s");
        assert_eq!(super::format_duration(Some(99)), "0.1s");
        assert_eq!(super::format_duration(Some(1_234)), "1.2s");
        assert_eq!(super::format_duration(Some(59_949)), "59.9s");
        assert_eq!(super::format_duration(Some(59_950)), "01m00s");
        assert_eq!(super::format_duration(Some(65_000)), "01m05s");
        assert_eq!(super::format_duration(Some(600_000)), "10m00s");
        assert_eq!(super::format_duration(Some(3_600_000)), "01h00m00s");
        assert_eq!(super::format_duration(Some(3_661_000)), "01h01m01s");
        assert_eq!(super::format_duration(Some(86_400_000)), "01d00h00m00s");
        assert_eq!(super::format_duration(Some(90_061_000)), "01d01h01m01s");
        assert_eq!(super::format_duration(None), "…");
    }

    #[test]
    fn token_counts_use_two_decimals_from_thousands_onward() {
        for (count, expected) in [
            (999, "999"),
            (1_000, "1.00k"),
            (1_285, "1.29k"),
            (999_994, "999.99k"),
            (999_995, "1.00M"),
            (1_000_000, "1.00M"),
            (1_234_567, "1.23M"),
        ] {
            assert_eq!(super::format_compact(count), expected);
        }
        assert_eq!(
            super::thinking_label(Some(1_200), None, 5_136),
            "Thinking for 1.2s · ≈1.28k tokens"
        );
    }

    #[test]
    fn reasoning_row_uses_thinking_for_label() {
        use std::collections::HashSet;

        let rows = vec![Row {
            text: "pondering".to_string(),
            tone: crate::model::Tone::Dim,
            kind: RowKind::Reasoning {
                tokens: Some(1_284),
            },
            block_id: Some("reasoning-0".to_string()),
            duration_ms: Some(1_234),
        }];
        let rendered = super::render_transcript_rows(
            &rows,
            120,
            0,
            &HashSet::new(),
            &HashSet::new(),
            &HashSet::new(),
        );
        let text = rendered
            .lines
            .iter()
            .flat_map(|line| line.spans.iter().map(|span| span.content.as_ref()))
            .collect::<String>();

        assert!(text.contains("[+] Thinking for 1.2s · 1.28k tokens"));
    }

    #[test]
    fn multiline_user_message_keeps_source_lines_adjacent_with_background() {
        use std::collections::HashSet;

        let rows = vec![Row {
            text: "❯ first line\nsecond line".to_string(),
            tone: crate::model::Tone::User,
            kind: RowKind::Plain,
            block_id: None,
            duration_ms: None,
        }];
        let rendered = super::render_transcript_rows(
            &rows,
            40,
            0,
            &HashSet::new(),
            &HashSet::new(),
            &HashSet::new(),
        );
        let visible: Vec<String> = rendered
            .lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect()
            })
            .collect();

        assert!(visible[0].contains("first line"));
        assert!(visible[1].contains("second line"));
        assert_eq!(
            rendered.lines[0].spans[0].style.bg,
            Some(super::USER_MESSAGE_BG)
        );
        assert_eq!(
            rendered.lines[1].spans[0].style.bg,
            Some(super::USER_MESSAGE_BG)
        );
        // The row spacer follows the complete message rather than each source line.
        assert_eq!(visible[2], "");
    }

    #[test]
    fn running_tool_name_is_static_in_cache_and_shimmer_applied_per_frame() {
        use std::collections::HashSet;

        let rows = vec![Row {
            text: "⏺ shell echo hello".to_string(),
            tone: crate::model::Tone::Tool,
            kind: RowKind::Tool,
            block_id: Some("tool-1".to_string()),
            duration_ms: None,
        }];
        let mut running = HashSet::new();
        running.insert("tool-1".to_string());
        let empty = HashSet::new();

        let rendered = super::render_transcript_rows(&rows, 120, 0, &empty, &running, &empty);
        // The cache records the running header target and keeps one static name span.
        assert_eq!(rendered.shimmer, vec![(0, "shell".to_string())]);
        let header = &rendered.lines[0];
        assert_eq!(header.spans[0].content, "⏺ ");
        assert_eq!(header.spans[1].content, "shell");
        assert_eq!(header.spans.len(), 2);

        let colors_at = |tick: usize| -> Vec<Option<ratatui::style::Color>> {
            let mut visible = rendered.lines.clone();
            super::apply_tool_shimmer(&mut visible, 0, 0, &rendered.shimmer, tick);
            let line = &visible[0];
            assert_eq!(
                line.spans[1..]
                    .iter()
                    .map(|s| s.content.as_ref())
                    .collect::<String>(),
                "shell"
            );
            line.spans[1..].iter().map(|s| s.style.fg).collect()
        };

        let cycle = super::shimmer_cycle_ticks("shell".chars().count());
        let tick0 = colors_at(0);
        // Mid-cycle the highlight center crosses the middle glyph.
        let tick_mid = colors_at(cycle / 2);
        let tick_cycle = colors_at(cycle);
        assert_eq!(tick0.len(), "shell".chars().count());
        // The sweep moves with the tick...
        assert_ne!(tick0, tick_mid);
        // ...and returns to the identical phase after one length-dependent cycle.
        assert_eq!(tick0, tick_cycle);
    }

    #[test]
    fn nested_tool_shimmer_targets_name_not_marker() {
        // A subagent running inside run_script is rendered nested: render_tool_row
        // inserts a `  │ ` prefix at span 0, shifting marker/name to 1/2.
        let (lines, _, _) = super::render_tool_row(
            "⏺ subagent {\"task\":\"research\"}",
            120,
            false,
            false,
            true,
        );
        let header = &lines[0];
        assert_eq!(header.spans[0].content, "  │ ");
        assert_eq!(header.spans[1].content, "⏺ ");
        let name_idx = super::header_name_span_index(header).expect("name span");
        assert_eq!(name_idx, 2);
        assert_eq!(header.spans[name_idx].content, "subagent");

        // The per-frame pass must replace the NAME span, leaving the marker intact.
        let mut visible = lines.clone();
        super::apply_tool_shimmer(&mut visible, 0, 0, &[(0, "subagent".to_string())], 4);
        let line = &visible[0];
        assert_eq!(
            line.spans[1].content, "⏺ ",
            "marker circle must not be shimmered"
        );
        let shimmered: String = line.spans[name_idx..]
            .iter()
            .map(|s| s.content.as_ref())
            .collect();
        assert_eq!(shimmered, "subagent");
        // The shimmered name carries the sweep color (not the static magenta).
        assert!(line.spans[name_idx].style.fg.is_some());
    }

    #[test]
    fn nested_running_row_captures_real_name_for_shimmer() {
        use std::collections::HashSet;
        let rows = vec![Row {
            text: "⏺ subagent {\"task\":\"x\"}".to_string(),
            tone: crate::model::Tone::Tool,
            kind: RowKind::Tool,
            block_id: Some("child-1".to_string()),
            duration_ms: None,
        }];
        let mut running = HashSet::new();
        running.insert("child-1".to_string());
        let mut nested = HashSet::new();
        nested.insert("child-1".to_string());
        let rendered =
            super::render_transcript_rows(&rows, 120, 0, &HashSet::new(), &running, &nested);
        // Must capture the tool name, not the shifted `⏺ ` marker.
        assert_eq!(rendered.shimmer, vec![(0, "subagent".to_string())]);
    }

    #[test]
    fn transcript_fingerprint_is_independent_of_tick_for_shimmer() {
        use serde_json::json;

        use crate::model::{App, Tone};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.running_tools.insert("tool-1".to_string());
        app.rows.push(Row {
            text: "⏺ shell echo hello".to_string(),
            tone: Tone::Tool,
            kind: RowKind::Tool,
            block_id: Some("tool-1".to_string()),
            duration_ms: None,
        });

        let first = super::transcript_fingerprint(&app, 120, 4);
        app.tick = 1;
        let second = super::transcript_fingerprint(&app, 120, 4);
        app.tick = 41;
        let third = super::transcript_fingerprint(&app, 120, 4);
        assert_eq!(first, second);
        assert_eq!(first, third);
    }

    #[test]
    fn draw_transcript_renders_installed_custom_avatar() {
        use ratatui::{backend::TestBackend, style::Color, Terminal};
        use serde_json::json;

        use crate::avatar::{AvatarAsset, StoredFrame, ASSET_VERSION};
        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        let rgba = [255u8, 0, 0, 255].repeat(16 * 12);
        app.avatar = Some(AvatarAsset {
            version: ASSET_VERSION,
            width: 16,
            height: 12,
            source: "t.gif".to_string(),
            frames: vec![StoredFrame {
                delay_ms: 100,
                rgba,
            }],
        });

        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal
            .draw(|frame| super::draw_transcript(frame, &mut app, frame.area()))
            .expect("draw custom avatar");

        assert_eq!(app.avatar_drawn_frame, Some(0));
        assert!(app.avatar_visible);
        let red = Color::Rgb(255, 0, 0);
        let buffer = terminal.backend().buffer();
        let mut has_red = false;
        for y in 0..6u16 {
            for x in 0..16u16 {
                let cell = &buffer[ratatui::layout::Position { x, y }];
                if cell.fg == red || cell.bg == red {
                    has_red = true;
                }
            }
        }
        assert!(has_red, "custom avatar color should reach the buffer");
    }

    #[test]
    fn draw_transcript_kitty_mode_reserves_blank_region_and_sets_rect() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.avatar_kitty = Some(crate::avatar::KittyAsset {
            cols: crate::kitty_img::AVATAR_COLS,
            rows: crate::kitty_img::AVATAR_ROWS,
            frames: vec![crate::avatar::KittyFrameAsset {
                png: vec![0x89, b'P', b'N', b'G'],
                gap_ms: 0,
            }],
        });

        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal
            .draw(|frame| super::draw_transcript(frame, &mut app, frame.area()))
            .expect("draw kitty placeholder");

        assert_eq!(
            app.kitty_rect,
            Some((
                0,
                0,
                crate::kitty_img::AVATAR_COLS,
                crate::kitty_img::AVATAR_ROWS
            ))
        );
        assert!(app.avatar_visible);
    }

    #[test]
    fn draw_transcript_keeps_running_tool_name_and_advances_shimmer_every_tick() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::{App, Tone};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.running_tools.insert("tool-1".to_string());
        app.rows.push(Row {
            text: "⏺ parallel_tool_name run a job".to_string(),
            tone: Tone::Tool,
            kind: RowKind::Tool,
            block_id: Some("tool-1".to_string()),
            duration_ms: None,
        });

        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        for tick in [0usize, 1, 2, 21, 41] {
            app.tick = tick;
            terminal
                .draw(|frame| super::draw_transcript(frame, &mut app, frame.area()))
                .expect("draw with shimmer");
        }
        let buffer_text: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(buffer_text.contains("parallel_tool_name"));
        assert!(app
            .transcript_lines
            .iter()
            .any(|line| line.contains("parallel_tool_name")));
    }

    #[test]
    fn long_cjk_markdown_is_wrapped_inside_transcript_buffer() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::{App, Row, RowKind, Tone};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        let long = format!("{} 结尾标记TAIL", "架构边界严格".repeat(24));
        app.rows.push(Row {
            text: long,
            tone: Tone::Normal,
            kind: RowKind::Markdown,
            block_id: None,
            duration_ms: None,
        });

        let mut terminal = Terminal::new(TestBackend::new(72, 40)).expect("terminal");
        terminal
            .draw(|frame| super::draw_transcript(frame, &mut app, frame.area()))
            .expect("draw wrapped CJK transcript");

        let buffer_text: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        // A wide CJK glyph occupies two cells; ratatui resets the spacer cell
        // to a default space, so flattening the buffer inserts spaces between
        // CJK glyphs. Filter whitespace to recover the rendered glyph stream.
        let compact_buffer: String = buffer_text
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .collect();
        assert!(
            compact_buffer.contains("结尾标记TAIL"),
            "wrapped CJK tail must be rendered inside the buffer"
        );
        assert!(
            app.transcript_lines
                .iter()
                .any(|line| line.contains("结尾标记TAIL")),
            "transcript line model must keep the wrapped tail"
        );
    }

    #[test]
    fn expanded_reasoning_content_is_rendered_as_markdown() {
        use std::collections::HashSet;

        let rows = vec![Row {
            text: "**bold reasoning** and `code`".to_string(),
            tone: crate::model::Tone::Dim,
            kind: RowKind::Reasoning {
                tokens: Some(1_284),
            },
            block_id: Some("reasoning-0".to_string()),
            duration_ms: Some(1_234),
        }];
        let mut expanded = HashSet::new();
        expanded.insert("reasoning-0".to_string());
        let rendered = super::render_transcript_rows(
            &rows,
            120,
            0,
            &expanded,
            &HashSet::new(),
            &HashSet::new(),
        );
        let text = rendered
            .lines
            .iter()
            .flat_map(|line| line.spans.iter().map(|span| span.content.as_ref()))
            .collect::<String>();

        assert!(text.contains("[-] Thinking for 1.2s · 1.28k tokens"));
        assert!(text.contains("bold reasoning"));
        assert!(!text.contains("**bold reasoning**"));
        assert!(text.contains("code"));
        assert!(!text.contains("`code`"));

        let reasoning_line = rendered
            .lines
            .iter()
            .find(|line| {
                line.spans
                    .iter()
                    .any(|span| span.content.contains("bold reasoning"))
            })
            .expect("reasoning markdown line");
        assert_eq!(reasoning_line.spans[0].content.as_ref(), "  │ ");
    }

    #[test]
    fn reasoning_timer_does_not_survive_turn_completion() {
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));

        app.handle_server_message(json!({
            "method": "session.reasoning",
            "params": { "text": "pondering" }
        }));
        assert!(app.reasoning_started_at.is_some());

        app.handle_server_message(json!({
            "method": "session.event",
            "params": {
                "event": {
                    "type": "turn/completed",
                    "outcome": { "status": "interrupted" }
                }
            }
        }));
        assert!(app.reasoning_started_at.is_none());
    }

    #[test]
    fn streaming_reasoning_shows_live_elapsed_label() {
        use std::time::{Duration, Instant};

        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.handle_server_message(json!({
            "method": "session.reasoning", "params": { "text": "pondering" }
        }));
        app.reasoning_started_at = Some(
            Instant::now()
                .checked_sub(Duration::from_secs(2))
                .expect("time shift"),
        );

        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        let mut render = |app: &mut App| {
            terminal
                .draw(|frame| super::draw(frame, app))
                .expect("draw reasoning");
            terminal
                .backend()
                .buffer()
                .content
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>()
        };
        assert!(render(&mut app).contains("Thinking for 2.0s · ≈3 tokens ..."));
        app.handle_server_message(json!({
            "method": "session.reasoning", "params": { "text": " ahead" }
        }));
        assert!(render(&mut app).contains(" · ≈4 tokens ..."));

        for event in [
            json!({"type":"model/usage", "turnId":"t", "step":0, "usage":{"reasoning":1284}}),
            json!({"type":"model/message", "turnId":"t", "step":0,
                   "message":{"text":"answer", "reasoning":"pondering ahead"}}),
        ] {
            app.handle_server_message(json!({"method":"session.event", "params":{"event":event}}));
        }
        let text = render(&mut app);
        assert!(text.contains("[+] Thinking for "));
        assert!(text.contains(" · 1.28k tokens"));
        assert!(!text.contains("tokens ..."));
        assert!(!text.contains('≈'));
    }

    #[test]
    fn drawing_releases_stale_backlog_after_content_shrinks() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::{App, Tone};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        for index in 0..80 {
            app.rows.push(Row {
                text: format!("row {index}"),
                tone: Tone::Normal,
                kind: RowKind::Plain,
                block_id: None,
                duration_ms: None,
            });
        }
        app.backlog = 5_000;

        let mut terminal = Terminal::new(TestBackend::new(80, 20)).expect("terminal");
        terminal
            .draw(|frame| super::draw_transcript(frame, &mut app, frame.area()))
            .expect("draw transcript");

        let max_backlog = app.transcript_lines.len().saturating_sub(20);
        assert_eq!(app.backlog, max_backlog);
        let first_start = app.transcript_window_start;
        assert_eq!(first_start, 0);

        app.backlog = app.backlog.saturating_sub(3);
        terminal
            .draw(|frame| super::draw_transcript(frame, &mut app, frame.area()))
            .expect("draw after scroll");
        assert_eq!(app.transcript_window_start, first_start + 3);
    }

    #[test]
    fn long_content_scrolls_from_latest_edge() {
        assert_eq!(visible_window(100, 40, 0), 60..100);
        assert_eq!(visible_window(100, 40, 10), 50..90);
        assert_eq!(visible_window(100, 40, 5_000), 0..40);
    }

    #[test]
    fn wraps_long_composer_text() {
        let layout = wrap_input("abcdefghij", "abcdefghij".chars().count(), 6);
        assert!(layout.lines.len() >= 2);
        assert_eq!(layout.lines[0].text, "abcd");
    }

    #[test]
    fn wraps_wide_cjk_without_panicking() {
        let layout = wrap_input(
            "一二三四五六七八九十",
            "一二三四五六七八九十".chars().count(),
            10,
        );
        assert!(layout.lines.len() >= 2);
    }

    #[test]
    fn backspace_deletes_cjk_and_full_grapheme_clusters() {
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));

        app.input = "你好a".to_string();
        app.cursor = app.input.chars().count();
        app.backspace();
        assert_eq!(app.input, "你好");
        app.backspace();
        assert_eq!(app.input, "你");
        app.backspace();
        assert_eq!(app.input, "");

        let family = "a👨‍👩‍👧b";
        app.input = family.to_string();
        app.cursor = app.input.chars().count();
        app.backspace(); // b
        assert_eq!(app.input, "a👨‍👩‍👧");
        app.backspace(); // entire family grapheme, not one scalar/component
        assert_eq!(app.input, "a");
    }

    #[test]
    fn arrow_keys_move_by_grapheme() {
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.input = "你好".to_string();
        app.cursor = app.input.chars().count();

        app.move_left();
        assert_eq!(app.cursor, 1);
        app.move_left();
        assert_eq!(app.cursor, 0);
        app.move_right();
        assert_eq!(app.cursor, 1);
    }

    #[test]
    fn agent_panel_supports_tabs_selection_history_and_close() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let attach = json!({
            "sessionId": "root",
            "subagents": [
                {
                    "subagent": {
                        "sessionId": "child-1",
                        "name": "scout",
                        "depth": 1,
                        "parentId": "root",
                        "kind": "subagent"
                    },
                    "state": "running",
                    "progress": {
                        "running": true,
                        "activeTool": { "name": "grep", "args": { "pattern": "agent" } }
                    }
                },
                {
                    "subagent": {
                        "sessionId": "child-2",
                        "name": "reviewer",
                        "depth": 1,
                        "parentId": "root",
                        "kind": "agent"
                    },
                    "state": "idle"
                }
            ]
        });
        let mut app = App::new("/tmp".to_string(), writer, attach);
        assert_eq!(app.agents.len(), 2);

        app.open_agent_picker();
        assert!(app.agent_picker_open);
        assert_eq!(app.agent_picker_index, 1);

        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw agent panel");

        app.switch_agent_tab(1);
        assert_eq!(app.panel_agents().len(), 1);
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw agents tab");

        app.switch_agent_tab(-1);
        assert_eq!(app.panel_agents().len(), 1);
        app.move_agent_selection(-1);
        assert_eq!(app.agent_picker_index, 0);
        app.open_selected_agent();
        assert!(!app.agent_picker_open);
        assert!(app.agent_history.is_none());

        app.open_agent_picker();
        app.open_selected_agent();
        assert_eq!(
            app.agent_history.as_ref().expect("agent history opens").id,
            "child-1"
        );
        if let Some(history) = app.agent_history.as_mut() {
            history.rows = vec![
                Row {
                    text: "AGENT INLINE VIEW MARKER 42".to_string(),
                    tone: crate::model::Tone::Normal,
                    kind: RowKind::Markdown,
                    block_id: None,
                    duration_ms: None,
                },
                Row {
                    text: "⏺ grep {\"pattern\":\"agent\"}\n⎿ ok matched agent panel".to_string(),
                    tone: crate::model::Tone::Tool,
                    kind: RowKind::Tool,
                    block_id: Some("agent-call-1".to_string()),
                    duration_ms: None,
                },
            ];
            history.scroll = 10_000;
        }
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw inline agent view");
        let buffer_text = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(buffer_text.contains("its own transcript"));
        assert!(buffer_text.contains("AGENT INLINE VIEW MARKER 42"));
        assert!(buffer_text.contains("[+] params"));
        assert!(buffer_text.contains("[+] ok"));
        assert!(!buffer_text.contains("task record(s)"));

        app.open_agent_picker();
        assert_eq!(app.agent_picker_index, 0);
        app.open_selected_agent();
        assert!(app.agent_history.is_none());

        app.handle_server_message(json!({
            "method": "agent.changed",
            "params": {
                "change": "closed",
                "subagent": { "sessionId": "child-1", "parentId": "root" }
            }
        }));
        assert_eq!(app.agents.len(), 1);
        assert!(app.agent_history.is_none());
    }

    #[test]
    fn agent_panel_marks_background_agents_with_bg_badge() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let attach = json!({
            "sessionId": "root",
            "subagents": [
                {
                    "subagent": {
                        "sessionId": "child-bg",
                        "name": "runner",
                        "depth": 1,
                        "parentId": "root",
                        "kind": "subagent",
                        "background": true
                    },
                    "state": "running",
                    "progress": { "running": true }
                },
                {
                    "subagent": {
                        "sessionId": "child-fg",
                        "name": "helper",
                        "depth": 1,
                        "parentId": "root",
                        "kind": "subagent"
                    },
                    "state": "idle"
                }
            ]
        });
        let mut app = App::new("/tmp".to_string(), writer, attach);
        app.open_agent_picker();

        let mut terminal = Terminal::new(TestBackend::new(140, 40)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw");
        let buffer_text = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(buffer_text.contains("runner"));
        assert!(
            buffer_text.contains("[bg]"),
            "background badge missing: {buffer_text}"
        );
        assert_eq!(buffer_text.matches("[bg]").count(), 1);
    }

    #[test]
    fn task_view_renders_grouped_tasks() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let attach = json!({
            "sessionId": "root",
            "snapshot": {
                "backgroundTasks": [{
                    "id": "bg-9",
                    "name": "scout",
                    "parentSessionId": "root",
                    "childSessionId": "child-9",
                    "status": "running",
                    "startedAt": 1_000,
                    "finishedAt": null,
                    "hasResult": false
                }],
                "processTasks": [{
                    "id": "shell:bg1",
                    "kind": "process",
                    "command": "pnpm test",
                    "status": "running",
                    "exitCode": null,
                    "startedAt": 500,
                    "finishedAt": null
                }]
            }
        });
        let mut app = App::new("/tmp".to_string(), writer, attach);
        app.open_task_view(None);

        let mut terminal = Terminal::new(TestBackend::new(140, 30)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw task tree");
        let buffer_text = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();

        assert!(buffer_text.contains("Tasks"));
        assert!(buffer_text.contains("scout"));
        assert!(buffer_text.contains("bg-9"));
        assert!(buffer_text.contains("running"));
        assert!(buffer_text.contains("pnpm test"));
        assert!(buffer_text.contains("[proc]"));
    }

    #[test]
    fn attach_events_replay_tool_rows() {
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let attach = json!({
            "sessionId": "replay-session",
            "lastSeq": 3,
            "state": "idle",
            "snapshot": null,
            "events": [
                {"seq": 1, "type": "input/accepted", "text": "build it"},
                {"seq": 2, "type": "tool/requested", "callId": "call-1", "name": "shell", "args": {"command": "cargo test"}},
                {"seq": 3, "type": "tool/result", "callId": "call-1", "result": {"status": "ok", "output": "BUILD_RESULT_MARKER"}}
            ]
        });

        let app = App::new("/tmp".to_string(), writer, attach);
        let tool = app
            .rows
            .iter()
            .find(|row| row.kind == RowKind::Tool && row.block_id.as_deref() == Some("call-1"))
            .expect("replayed tool row");
        assert!(tool.text.contains("cargo test"));
        assert!(tool.text.contains("BUILD_RESULT_MARKER"));
    }

    #[test]
    fn resumes_long_snapshot_with_a_hard_recent_limit() {
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let items = (0..500)
            .map(|index| json!({ "kind": "user", "text": format!("m{index}") }))
            .collect::<Vec<_>>();
        let attach = json!({
            "sessionId": "hydrate-session",
            "lastSeq": 1200,
            "snapshot": { "transcript": items }
        });
        let app = App::new("/tmp".to_string(), writer, attach);
        // Omission marker + 200 retained entries + connected status line.
        assert_eq!(app.rows.len(), 202);
        assert!(app.rows[0].text.contains("omitted 300 older"));
        assert_eq!(app.rows[1].text, "❯ m300");
        assert_eq!(app.rows[200].text, "❯ m499");
    }

    #[test]
    fn slash_command_optimistic_row_suppresses_daemon_input_echo() {
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let attach = json!({ "sessionId": "workflow-session", "lastSeq": 0 });
        let mut app = App::new("/tmp".to_string(), writer, attach);
        let initial_rows = app.rows.len();

        app.run_command_line("/workflow audit this");
        assert_eq!(app.rows.len(), initial_rows + 1);

        app.handle_server_message(json!({
            "method": "session.event",
            "params": { "event": {
                "seq": 1,
                "type": "input/accepted",
                "text": "audit this",
                "mode": "workflow"
            }}
        }));
        assert_eq!(app.rows.len(), initial_rows + 1);
        assert!(app
            .rows
            .last()
            .is_some_and(|row| row.text.contains("/workflow audit this")));

        app.handle_server_message(json!({
            "method": "session.event",
            "params": { "event": {
                "seq": 2,
                "type": "input/accepted",
                "text": "normal prompt"
            }}
        }));
        assert_eq!(app.rows.len(), initial_rows + 2);
    }

    #[test]
    fn snapshot_tool_details_load_by_call_id() {
        use serde_json::json;

        use crate::model::App;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let attach = json!({
            "sessionId": "snapshot-session",
            "lastSeq": 4_096,
            "state": "idle",
            "events": [],
            "snapshot": {
                "lastSeq": 4_096,
                "state": "idle",
                "transcript": [
                    {"kind": "tool", "callId": "lazy-call", "name": "read_file", "status": "ok", "summary": "old result summary"}
                ],
                "pendingApprovals": [],
                "usage": {}
            }
        });

        let mut app = App::new("/tmp".to_string(), writer, attach);
        assert!(app
            .rows
            .iter()
            .any(|row| row.kind == RowKind::Tool && row.text.contains("loading params")));

        app.request_tool_details("lazy-call");
        app.handle_server_message(json!({
            "id": 100,
            "result": {
                "requested": {
                    "type": "tool/requested",
                    "callId": "lazy-call",
                    "name": "read_file",
                    "args": {"path": "very/long/file.rs"}
                },
                "result": {
                    "type": "tool/result",
                    "callId": "lazy-call",
                    "result": {"status": "ok", "output": "LAZY_DETAIL_MARKER"}
                }
            }
        }));

        let tool = app
            .rows
            .iter()
            .find(|row| row.kind == RowKind::Tool && row.block_id.as_deref() == Some("lazy-call"))
            .expect("snapshot tool row");
        assert!(tool.text.contains("very/long/file.rs"));
        assert!(tool.text.contains("LAZY_DETAIL_MARKER"));
    }

    #[test]
    fn plan_lines_distinguish_pending_running_and_completed_steps() {
        use ratatui::prelude::Modifier;

        use crate::model::{PlanStatus, PlanStep};

        let steps = vec![
            PlanStep {
                text: "pending step".to_string(),
                status: PlanStatus::Pending,
            },
            PlanStep {
                text: "running step".to_string(),
                status: PlanStatus::InProgress,
            },
            PlanStep {
                text: "done step".to_string(),
                status: PlanStatus::Completed,
            },
        ];
        let lines = super::render_plan_lines(&steps, 0, 80);
        let text = |line: &ratatui::text::Line<'static>| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        };

        assert!(text(&lines[0]).contains("○ pending step"));
        assert!(text(&lines[1]).contains("⠋ running step"));
        assert!(text(&lines[2]).contains("✓ done step"));

        assert!(lines[0]
            .spans
            .iter()
            .all(|span| !span.style.add_modifier.contains(Modifier::BOLD)));
        assert!(lines[1]
            .spans
            .iter()
            .all(|span| span.style.add_modifier.contains(Modifier::BOLD)));
        assert!(lines[2]
            .spans
            .iter()
            .all(|span| !span.style.add_modifier.contains(Modifier::BOLD)));

        let area = super::render_plan_area_lines(&steps, 0, 80);
        assert_eq!(area.len(), steps.len() + 3);
        assert_eq!(text(&area[0]), "");
        assert_eq!(text(&area[1]), "  plan");
        assert_eq!(text(area.last().expect("bottom spacing")), "");
    }

    #[test]
    fn presentation_badge_stays_visible_when_plan_is_active() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::{App, PlanStatus, PlanStep};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.presentation = Some("code".to_string());
        app.plan_steps = vec![PlanStep {
            text: "fix the badge layout".to_string(),
            status: PlanStatus::InProgress,
        }];

        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw with plan and badge");

        let buffer_text: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        let compact: String = buffer_text
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .collect();
        assert!(
            compact.contains("codemode"),
            "code mode badge must remain visible with a plan; compact buffer: {compact}"
        );
        assert!(
            compact.contains("fixthebadgelayout"),
            "active plan step must still render; compact buffer: {compact}"
        );
    }

    #[test]
    fn main_task_status_sits_between_plan_and_code_mode_badge() {
        use ratatui::{backend::TestBackend, style::Color, Terminal};
        use serde_json::json;

        use crate::model::{
            App, BackgroundTask, BackgroundTaskStatus, PlanStatus, PlanStep, ProcessTask,
        };

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.session_id = "root".to_string();
        app.presentation = Some("code".to_string());
        app.plan_steps = vec![PlanStep {
            text: "keep the order stable".to_string(),
            status: PlanStatus::InProgress,
        }];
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

        let mut terminal = Terminal::new(TestBackend::new(140, 44)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw plan, tasks and code mode");

        let buffer = terminal.backend().buffer();
        let width = terminal.size().unwrap().width;
        let height = terminal.size().unwrap().height;
        let row_text = |y: u16| -> String {
            (0..width)
                .map(|x| buffer[ratatui::layout::Position { x, y }].symbol())
                .collect()
        };
        let find_row = |needle: &str| -> u16 {
            for y in 0..height {
                if row_text(y).contains(needle) {
                    return y;
                }
            }
            panic!("missing row containing {needle:?}");
        };

        let plan_y = find_row("plan");
        let task_y = find_row("main tasks");
        let code_y = find_row("code mode");
        assert!(plan_y < task_y, "plan should be above task status");
        assert!(task_y < code_y, "task status should be above code mode");

        let composer_y = (0..height)
            .find(|y| {
                (0..width).any(|x| {
                    buffer[ratatui::layout::Position { x, y: *y }].bg == super::COMPOSER_BG
                })
            })
            .expect("composer background");
        assert_eq!(code_y + 1, composer_y, "code mode must touch composer");

        let task_x = row_text(task_y).find("◆").expect("task marker rendered");
        assert_eq!(
            buffer[ratatui::layout::Position {
                x: u16::try_from(task_x).unwrap(),
                y: task_y
            }]
            .fg,
            Color::Rgb(168, 85, 247)
        );
        let mut rendered = String::new();
        for y in 0..height {
            rendered.push_str(&row_text(y));
        }
        assert!(rendered.contains("sleep 30"));
        assert!(rendered.contains("scout"));
        assert!(
            !rendered.contains("agents ·"),
            "main tasks must not open the agent panel"
        );
    }

    #[test]
    fn markdown_copy_button_registers_a_clickable_screen_region() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::{App, Tone};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        let source = "| A | B |\n| --- | --- |\n| 1 | 2 |";
        app.rows.push(Row {
            text: source.to_string(),
            tone: Tone::Normal,
            kind: RowKind::Markdown,
            block_id: None,
            duration_ms: None,
        });

        let mut terminal = Terminal::new(TestBackend::new(120, 60)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw markdown table");

        let region = app
            .copy_regions
            .iter()
            .find(|region| region.text == source)
            .expect("visible copy region");
        assert!(region.width >= 6);
        let (x, y) = (region.x, region.y);
        assert_eq!(app.copy_text_at(x + 1, y).as_deref(), Some(source));
        assert!(app.copy_text_at(x.saturating_sub(1), y).is_none());

        let expiry = app
            .copy_feedback
            .expect("copy feedback after click")
            .expires_at;
        assert!(!app.expire_copy_feedback(expiry - std::time::Duration::from_millis(1)));

        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw copied state");
        assert!(app
            .transcript_lines
            .iter()
            .any(|line| line.contains("[copied ✅]")));

        assert!(app.expire_copy_feedback(expiry));
        assert!(app.copy_feedback.is_none());
    }

    #[test]
    fn transcript_selection_highlights_full_width_of_wide_lines() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::{App, Tone};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        for text in ["中文第一行内容", "中文第二行内容测试", "中文第三行结尾"]
        {
            app.rows.push(Row {
                text: text.to_string(),
                tone: Tone::Normal,
                kind: RowKind::Plain,
                block_id: None,
                duration_ms: None,
            });
        }

        let mut terminal = Terminal::new(TestBackend::new(60, 20)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw transcript");

        let indices: Vec<usize> = app
            .transcript_lines
            .iter()
            .enumerate()
            .filter_map(|(index, line)| line.contains("中文第").then_some(index))
            .collect();
        assert_eq!(indices.len(), 3);
        let (first, middle, last) = (indices[0], indices[1], indices[2]);

        // Span from the start of the first line past the end of the last line.
        app.transcript_selection_anchor = Some((first, 0));
        app.transcript_selection_head = Some((last, 200));
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw selection");

        let buffer = terminal.backend().buffer();
        let y = app.transcript_origin_y + (middle - app.transcript_window_start) as u16;
        let line = &app.transcript_lines[middle];

        // Every glyph's leading cell on the middle (fully-selected) line must
        // carry the selection background, including glyphs past the old
        // `chars().count()` cell bound for wide text.
        let mut x = app.transcript_origin_x;
        for ch in line.chars() {
            let position = ratatui::layout::Position { x, y };
            let cell = &buffer[position];
            assert_eq!(
                cell.bg,
                ratatui::style::Color::Blue,
                "glyph {ch:?} at column {x} on a wide middle line is not selected"
            );
            x += unicode_width::UnicodeWidthChar::width(ch).unwrap_or(1) as u16;
        }
        assert!(x > app.transcript_origin_x + line.chars().count() as u16);
    }

    #[test]
    fn transcript_copy_reconstructs_wrapped_prose_and_code() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::{App, Tone};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        let prose = "This is a fairly long English paragraph used to exercise soft wrapping across several terminal rows in a narrow viewport.";
        app.rows.push(Row {
            text: prose.to_string(),
            tone: Tone::Normal,
            kind: RowKind::Markdown,
            block_id: None,
            duration_ms: None,
        });
        app.rows.push(Row {
            text: "```rust\nfn main() {\n    println!(\"hi\");\n}\n```".to_string(),
            tone: Tone::Normal,
            kind: RowKind::Markdown,
            block_id: None,
            duration_ms: None,
        });
        let cjk =
            "这是一段用来验证中文在窄终端里按字符软折行后，复制仍能无缝还原成完整句子的测试文本。";
        app.rows.push(Row {
            text: cjk.to_string(),
            tone: Tone::Normal,
            kind: RowKind::Markdown,
            block_id: None,
            duration_ms: None,
        });
        let user_text = "a user message that wraps across several terminal rows for copy";
        app.rows.push(Row {
            text: user_text.to_string(),
            tone: Tone::User,
            kind: RowKind::Plain,
            block_id: None,
            duration_ms: None,
        });

        let mut terminal = Terminal::new(TestBackend::new(40, 60)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw transcript");

        // Select the whole wrapped prose paragraph.
        let prose_start = app
            .transcript_lines
            .iter()
            .position(|line| line.contains("This is"))
            .expect("prose start");
        let prose_end = app
            .transcript_lines
            .iter()
            .position(|line| line.contains("viewport."))
            .expect("prose end");
        app.transcript_selection_anchor = Some((prose_start, 0));
        app.transcript_selection_head = Some((prose_end, 200));
        assert_eq!(app.selected_transcript_text().as_deref(), Some(prose));

        // Select every code-body line (metadata flagged code) and expect the
        // exact source with indentation and no leading padding space.
        let code_indices: Vec<usize> = app
            .transcript_meta
            .iter()
            .enumerate()
            .filter_map(|(index, meta)| meta.code.then_some(index))
            .collect();
        assert!(!code_indices.is_empty(), "code lines should be flagged");
        let first = code_indices[0];
        let last = *code_indices.last().unwrap();
        app.transcript_selection_anchor = Some((first, 0));
        app.transcript_selection_head = Some((last, 200));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some("fn main() {\n    println!(\"hi\");\n}")
        );

        // CJK soft wraps carry no separator and must glue back together.
        let cjk_start = app
            .transcript_lines
            .iter()
            .position(|line| line.contains("这是一段"))
            .expect("cjk start");
        let cjk_end = app
            .transcript_lines
            .iter()
            .rposition(|line| line.contains('。'))
            .expect("cjk end");
        app.transcript_selection_anchor = Some((cjk_start, 0));
        app.transcript_selection_head = Some((cjk_end, 200));
        assert_eq!(app.selected_transcript_text().as_deref(), Some(cjk));

        // Plain user rows use wrap_text_tracked; the boundary space may be
        // trimmed from the stored line and must be restored on copy.
        let user_start = app
            .transcript_lines
            .iter()
            .position(|line| line.contains("a user message"))
            .expect("user start");
        let user_end = app
            .transcript_lines
            .iter()
            .rposition(|line| line.contains("copy"))
            .expect("user end");
        app.transcript_selection_anchor = Some((user_start, 0));
        app.transcript_selection_head = Some((user_end, 200));
        assert_eq!(
            app.selected_transcript_text().as_deref(),
            Some(user_text),
            "user row copy must reconstruct the wrapped text"
        );
    }

    fn ask_app(with_prompt: bool) -> crate::model::App {
        use crate::model::{App, Tone, UserInputOption, UserInputState};
        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, serde_json::json!({}));
        app.presentation = Some("code".to_string());
        for index in 0..24 {
            app.rows.push(Row {
                text: format!("transcript content row {index}"),
                tone: Tone::Normal,
                kind: RowKind::Plain,
                block_id: None,
                duration_ms: None,
            });
        }
        if with_prompt {
            app.user_input = Some(UserInputState {
                request_id: "ask-1".to_string(),
                session_id: None,
                header: Some("confirm".to_string()),
                question: "Do you want to proceed with this action?".to_string(),
                options: vec![
                    UserInputOption {
                        label: "Yes, run it".to_string(),
                        description: None,
                    },
                    UserInputOption {
                        label: "No, cancel".to_string(),
                        description: None,
                    },
                ],
                allow_supplement: true,
                selected: 0,
                composing: false,
                draft: String::new(),
                draft_cursor: 0,
            });
        }
        app
    }

    fn badge_row(terminal: &ratatui::Terminal<ratatui::backend::TestBackend>) -> u16 {
        let buffer = terminal.backend().buffer();
        for y in 0..terminal.size().unwrap().height {
            let text: String = (0..terminal.size().unwrap().width)
                .map(|x| buffer[ratatui::layout::Position { x, y }].symbol())
                .collect();
            if text.contains("code mode") {
                return y;
            }
        }
        panic!("code mode badge not found");
    }

    fn composer_top_row(terminal: &ratatui::Terminal<ratatui::backend::TestBackend>) -> u16 {
        let buffer = terminal.backend().buffer();
        let width = terminal.size().unwrap().width;
        let height = terminal.size().unwrap().height;
        for y in 0..height {
            if (0..width)
                .any(|x| buffer[ratatui::layout::Position { x, y }].bg == super::COMPOSER_BG)
            {
                return y;
            }
        }
        panic!("composer background not found");
    }

    #[test]
    fn ask_human_reserves_layout_and_keeps_badge_glued_to_composer() {
        use ratatui::{backend::TestBackend, Terminal};

        let mut prompted = ask_app(true);
        let mut terminal = Terminal::new(TestBackend::new(120, 44)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut prompted))
            .expect("draw prompted");

        // The ask slot is laid out below the transcript with no overlap.
        let ask_rect = prompted.user_input_rect.expect("ask slot allocated");
        assert!(ask_rect.height >= 7, "ask slot too short: {ask_rect:?}");
        assert_eq!(
            prompted.transcript_rect.bottom(),
            ask_rect.y,
            "transcript must end exactly where the ask slot begins"
        );
        assert!(ask_rect.bottom() <= badge_row(&terminal));

        // The code badge stays on the row directly above the composer block.
        let badge_y = badge_row(&terminal);
        let composer_y = composer_top_row(&terminal);
        assert_eq!(badge_y + 1, composer_y);

        // Opening ask_human must not move the badge relative to the composer.
        let mut plain = ask_app(false);
        let mut plain_terminal = Terminal::new(TestBackend::new(120, 44)).expect("terminal");
        plain_terminal
            .draw(|frame| super::draw(frame, &mut plain))
            .expect("draw plain");
        assert_eq!(badge_row(&plain_terminal), badge_y);
        assert_eq!(composer_top_row(&plain_terminal), composer_y);
    }

    #[test]
    fn ask_human_height_tracks_content() {
        use crate::model::UserInputState;
        let state = UserInputState {
            request_id: "r".into(),
            session_id: None,
            header: None,
            question: "Question?".into(),
            options: vec![],
            allow_supplement: false,
            selected: 0,
            composing: false,
            draft: String::new(),
            draft_cursor: 0,
        };
        let height = super::user_input_desired_height(&state, 100);
        // question + blank + hint + 2 borders.
        assert!(height >= 5);
    }

    #[test]
    fn markdown_link_records_clickable_region() {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        use crate::model::{App, Tone};

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.rows.push(Row {
            text: "Read [the docs](https://example.com/docs) for details.".to_string(),
            tone: Tone::Normal,
            kind: RowKind::Markdown,
            block_id: None,
            duration_ms: None,
        });
        let mut terminal = Terminal::new(TestBackend::new(100, 30)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw link");

        assert_eq!(app.link_regions.len(), 1);
        let region = &app.link_regions[0];
        assert_eq!(region.url, "https://example.com/docs");
        // "Read " is 5 cells, then "the docs" is 8.
        assert_eq!(region.x, 5);
        assert_eq!(region.width, 8);
        assert_eq!(
            app.link_at(region.x + 1, region.y),
            Some("https://example.com/docs")
        );
        assert!(app.link_at(region.x.saturating_sub(1), region.y).is_none());
        assert!(app.link_at(region.x, region.y + 1).is_none());
    }

    /// Renders the full UI with a composed input and returns the app plus the
    /// TestBackend terminal. `confirmed` emulates a Tab-completed slash command
    /// whose leading `/` is hidden by the composer.
    fn composer_fixture(
        width: u16,
        height: u16,
        input: &str,
        cursor: usize,
        confirmed: Option<&str>,
    ) -> (
        crate::model::App,
        ratatui::Terminal<ratatui::backend::TestBackend>,
    ) {
        use ratatui::{backend::TestBackend, Terminal};
        use serde_json::json;

        let (writer, _peer) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = crate::model::App::new("/tmp".to_string(), writer, json!({}));
        app.input = input.to_string();
        app.cursor = cursor.min(input.chars().count());
        if let Some(name) = confirmed {
            app.confirmed_command = Some(name.to_string());
        }
        let mut terminal = Terminal::new(TestBackend::new(width, height)).expect("terminal");
        terminal
            .draw(|frame| super::draw(frame, &mut app))
            .expect("draw composer");
        (app, terminal)
    }

    fn cursor_cell_is_blank(
        app: &crate::model::App,
        terminal: &mut ratatui::Terminal<ratatui::backend::TestBackend>,
    ) -> ratatui::layout::Position {
        let (x, y) = app.cursor_pos.expect("cursor position");
        let pos = ratatui::layout::Position::new(x, y);
        let symbol = terminal.backend().buffer()[pos].symbol();
        assert_eq!(
            symbol, " ",
            "cursor {pos:?} must sit on an empty cell, got {symbol:?}"
        );
        pos
    }

    #[test]
    fn composer_cursor_after_wrapped_ascii_sits_after_last_glyph() {
        let input = "a".repeat(50);
        let (app, mut terminal) = composer_fixture(40, 20, &input, input.chars().count(), None);
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        // First row fits 36 cells; the final 14 land on the continuation row,
        // where the last `a` is at x=16 and the caret belongs at x=17.
        assert_eq!(pos.x, 17);
        let buf = terminal.backend().buffer();
        assert_eq!(
            buf[ratatui::layout::Position {
                x: pos.x - 1,
                y: pos.y
            }]
            .symbol(),
            "a"
        );
    }

    #[test]
    fn composer_cursor_after_wrapped_cjk_sits_after_wide_glyph() {
        let input = "中文测试".repeat(12); // 48 CJK = 96 cells -> 3 visual rows
        let (app, mut terminal) = composer_fixture(40, 20, &input, input.chars().count(), None);
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        // Last row holds 12 wide chars starting at x=3; the final glyph occupies
        // x=25..26, so the caret must be at x=27.
        assert_eq!(pos.x, 27);
        let buf = terminal.backend().buffer();
        assert_eq!(
            buf[ratatui::layout::Position {
                x: pos.x - 2,
                y: pos.y
            }]
            .symbol(),
            "试"
        );
    }

    #[test]
    fn composer_cursor_after_shift_enter_lands_on_new_empty_row() {
        // "abc\n" -> the trailing empty logical line is a continuation row.
        let (app, mut terminal) = composer_fixture(40, 20, "abc\n", 4, None);
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        assert_eq!(pos.x, 3); // pad(1) + two-column "  " indent

        // The caret before the newline stays right after `c` on the first row.
        let (app, mut terminal) = composer_fixture(40, 20, "abc\n", 3, None);
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        assert_eq!(pos.x, 6); // pad(1) + "❯ "(2) + "abc"(3)
        let buf = terminal.backend().buffer();
        assert_eq!(
            buf[ratatui::layout::Position {
                x: pos.x - 1,
                y: pos.y
            }]
            .symbol(),
            "c"
        );
    }

    #[test]
    fn composer_cursor_at_soft_wrap_boundary_uses_continuation_start() {
        // Width 22 -> 18 cells of text per row; 19 chars wrap as 18 + 1.
        let input = "a".repeat(19);
        // cursor 18 is the shared boundary: before the 19th char, i.e. the
        // start of the continuation row.
        let (app, terminal) = composer_fixture(22, 20, &input, 18, None);
        let (x, y) = app.cursor_pos.expect("cursor position");
        let pos = ratatui::layout::Position::new(x, y);
        assert_eq!((pos.x, pos.y), (3, 12));
        assert_eq!(terminal.backend().buffer()[pos].symbol(), "a");

        // After the boundary char the caret is one cell to its right.
        let (app, mut terminal) = composer_fixture(22, 20, &input, 19, None);
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        assert_eq!(pos.x, 4);
    }

    #[test]
    fn composer_cursor_after_scroll_keeps_bottom_visible_row() {
        let input = "a".repeat(200); // 6 visual rows at 36 cells/row, only 3 shown
        let (app, mut terminal) = composer_fixture(40, 20, &input, input.chars().count(), None);
        assert_eq!(app.composer_cursor_line, 5);
        assert_eq!(app.composer_scroll, 3);
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        assert_eq!(pos.x, 23); // 3 + 20 remaining chars
        assert_eq!(pos.y, app.composer_y + 2); // cursor row is the last visible row
    }

    #[test]
    fn confirmed_slash_hidden_column_only_shifts_first_visual_row() {
        // Regression: the hidden leading '/' compensation must not be applied to
        // wrapped continuation rows, which do not contain the '/'. Doing so
        // pulled the block caret one cell onto the final glyph.
        let ascii_input = format!("/command {}", "a".repeat(42));
        let (app, mut terminal) = composer_fixture(
            40,
            20,
            &ascii_input,
            ascii_input.chars().count(),
            Some("command"),
        );
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        assert_eq!(pos.x, 18, "continuation caret must be after the last `a`");
        let buf = terminal.backend().buffer();
        assert_eq!(
            buf[ratatui::layout::Position {
                x: pos.x - 1,
                y: pos.y
            }]
            .symbol(),
            "a"
        );

        let cjk_input = format!("/plan {}", "中".repeat(30));
        let (app, mut terminal) =
            composer_fixture(40, 20, &cjk_input, cjk_input.chars().count(), Some("plan"));
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        assert_eq!(
            pos.x, 33,
            "continuation caret must clear the last wide glyph"
        );
        assert_eq!(
            terminal.backend().buffer()[ratatui::layout::Position {
                x: pos.x - 2,
                y: pos.y
            }]
            .symbol(),
            "中"
        );

        // The first visual row still needs the one-column compensation.
        let first_row = "/command hello";
        let (app, mut terminal) = composer_fixture(
            40,
            20,
            first_row,
            first_row.chars().count(),
            Some("command"),
        );
        let pos = cursor_cell_is_blank(&app, &mut terminal);
        assert_eq!(pos.x, 16); // 3 + 13 visible chars ("command hello")
        assert_eq!(
            terminal.backend().buffer()[ratatui::layout::Position {
                x: pos.x - 1,
                y: pos.y
            }]
            .symbol(),
            "o"
        );
    }

    #[test]
    fn shimmer_long_line_has_seamless_wrap_and_smooth_steps() {
        use ratatui::style::Color;

        // Long plan steps are common on wide terminals; the old fixed 42-tick
        // phase snapped the highlight from the far right back to the left at the
        // cycle boundary, flashing near-white -> base color.
        let text = "x".repeat(160);
        let base = (34u8, 211u8, 238u8);
        let cycle = super::shimmer_cycle_ticks(text.chars().count());
        assert!(
            cycle > 42,
            "long lines need a length-scaled cycle, got {cycle}"
        );

        let rgb_at = |tick: usize| -> Vec<(u8, u8, u8)> {
            super::shimmer_text(&text, tick, base, true)
                .into_iter()
                .map(|span| match span.style.fg {
                    Some(Color::Rgb(r, g, b)) => (r, g, b),
                    other => panic!("expected rgb shimmer color, got {other:?}"),
                })
                .collect()
        };

        // The frame before the wrap and the first frame of the next cycle are
        // both fully unlit, so the seam introduces no color change at all.
        let before_wrap = rgb_at(cycle - 1);
        let after_wrap = rgb_at(cycle);
        assert_eq!(before_wrap, after_wrap);
        assert!(before_wrap.iter().all(|&rgb| rgb == base));

        // No adjacent frame may hard-jump a channel. The strobing regression
        // jumped a channel by ~90 per 60 ms frame on short tool names; keep the
        // budget tight enough to catch that (a wide ramp bounds the step).
        let max_step = max_frame_channel_step(&text, base);
        assert!(
            max_step <= 30,
            "shimmer frame-to-frame color jump too large: {max_step}"
        );
    }

    #[test]
    fn shimmer_short_tool_name_does_not_strobe_between_frames() {
        // The nested-subagent regression used a fast constant step with a narrow
        // ramp, producing a ~90/255 channel jump per frame on an 8-char name.
        for text in ["subagent", "shell", "run_script", "grep"] {
            let step = max_frame_channel_step(text, (192u8, 132u8, 252u8));
            assert!(step <= 30, "{text} shimmer strobed with step {step}");
        }
    }

    fn max_frame_channel_step(text: &str, base: (u8, u8, u8)) -> u8 {
        let cycle = super::shimmer_cycle_ticks(text.chars().count());
        let rgb_at = |tick: usize| -> Vec<(u8, u8, u8)> {
            super::shimmer_text(text, tick, base, true)
                .into_iter()
                .map(|span| match span.style.fg {
                    Some(ratatui::style::Color::Rgb(r, g, b)) => (r, g, b),
                    other => panic!("expected rgb shimmer color, got {other:?}"),
                })
                .collect()
        };
        let mut max_step = 0u8;
        for tick in 0..cycle {
            let current = rgb_at(tick);
            let next = rgb_at((tick + 1) % cycle);
            for i in 0..current.len() {
                max_step = max_step.max(current[i].0.abs_diff(next[i].0));
                max_step = max_step.max(current[i].1.abs_diff(next[i].1));
                max_step = max_step.max(current[i].2.abs_diff(next[i].2));
            }
        }
        max_step
    }

    #[test]
    fn shimmer_short_name_cycle_returns_to_same_phase() {
        let text = "shell";
        let cycle = super::shimmer_cycle_ticks(text.chars().count());
        let colors = |tick: usize| {
            super::shimmer_text(text, tick, (192, 132, 252), true)
                .into_iter()
                .map(|span| span.style.fg)
                .collect::<Vec<_>>()
        };
        assert_ne!(colors(0), colors(cycle / 2));
        assert_eq!(colors(0), colors(cycle));
    }

    #[test]
    fn openable_url_allows_web_and_mail_only() {
        assert!(crate::model::App::is_openable_url("https://example.com"));
        assert!(crate::model::App::is_openable_url("http://example.com"));
        assert!(crate::model::App::is_openable_url("mailto:a@b.com"));
        assert!(!crate::model::App::is_openable_url("javascript:alert(1)"));
        assert!(!crate::model::App::is_openable_url("file:///etc/passwd"));
    }
}

#[cfg(test)]
mod steer_dock_tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;
    use serde_json::json;

    #[test]
    fn pending_dock_renders_steer_and_queue() {
        let (writer, _peer) = crate::transport::test_pair().expect("socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.running = true;
        app.current_turn_id = Some("turn_abc123".to_string());
        app.pending_inputs.push(PendingInput {
            id: "i1".to_string(),
            text: "steer me".to_string(),
            kind: PendingKind::Steer,
            turn_id: Some("turn_abc123".to_string()),
            image_names: Vec::new(),
        });
        app.pending_inputs.push(PendingInput {
            id: "i2".to_string(),
            text: "queue me".to_string(),
            kind: PendingKind::Queue,
            turn_id: None,
            image_names: Vec::new(),
        });
        app.handle_server_message(json!({"method":"session.event", "params":{"event":{"type":"input/accepted","source":"peer","intent":"notification","inputId":"n","text":"raw report"}}}));
        // Three item rows plus one trailing separator gap.
        assert_eq!(pending_dock_height(&app), 4);

        let mut terminal = Terminal::new(TestBackend::new(100, 40)).expect("terminal");
        terminal.draw(|frame| draw(frame, &mut app)).expect("draw");
        let joined: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(joined.contains("◆ pending · background task  raw report"));
        assert!(joined.contains("steer me"));
        assert!(joined.contains("queue me"));
        assert!(joined.contains("turn abc123"));
    }

    #[test]
    fn delivered_task_notification_collapses_long_body() {
        let (writer, _peer) = crate::transport::test_pair().expect("socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        let body = (1..=5)
            .map(|index| format!("line-{index}"))
            .collect::<Vec<_>>()
            .join("\n");
        app.rows.push(Row {
            text: format!("◆ background task · completed · worker · t42 · delivered\n{body}"),
            tone: Tone::Notification,
            kind: RowKind::Notification,
            block_id: Some("notification-test".to_string()),
            duration_ms: None,
        });

        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal.draw(|frame| draw(frame, &mut app)).expect("draw");
        let width = terminal.size().unwrap().width;
        let height = terminal.size().unwrap().height;
        let row_text = |y: u16| -> String {
            (0..width)
                .map(|x| terminal.backend().buffer()[ratatui::layout::Position { x, y }].symbol())
                .collect()
        };

        let collapsed: String = (0..height).map(row_text).collect::<Vec<_>>().join("\n");
        assert!(collapsed.contains("[+]"));
        assert!(collapsed.contains("background task · completed"));
        assert!(!collapsed.contains("line-1"));

        let header_y = (0..height)
            .find(|y| row_text(*y).contains("background task · completed"))
            .expect("header row");
        let header_x = row_text(header_y).find("◆").expect("header marker") as u16;
        assert_eq!(
            terminal.backend().buffer()[ratatui::layout::Position {
                x: header_x,
                y: header_y
            }]
            .fg,
            ratatui::style::Color::Rgb(168, 85, 247)
        );

        app.expanded_blocks.insert("notification-test".to_string());
        terminal
            .draw(|frame| draw(frame, &mut app))
            .expect("draw expanded");
        let row_text = |y: u16| -> String {
            (0..width)
                .map(|x| terminal.backend().buffer()[ratatui::layout::Position { x, y }].symbol())
                .collect()
        };
        let expanded: String = (0..height).map(row_text).collect::<Vec<_>>().join("\n");
        assert!(expanded.contains("[-]"));
        assert!(expanded.contains("line-1"));

        let body_y = (0..height)
            .find(|y| row_text(*y).contains("line-1"))
            .expect("body row");
        assert_eq!(
            terminal.backend().buffer()[ratatui::layout::Position { x: 2, y: body_y }].fg,
            super::RESULT_TEXT_COLOR
        );
    }
}

#[cfg(test)]
mod attachment_chip_tests {
    use super::*;
    use crate::attachments::PendingAttachment;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;
    use serde_json::json;

    fn app_with_chips() -> App {
        let (writer, _peer) = crate::transport::test_pair().expect("socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.pending_attachments.push(PendingAttachment {
            id: "att_1".to_string(),
            name: "photo.png".to_string(),
            media_type: "image/png".to_string(),
            size: 128 * 1024,
        });
        app.pending_attachments.push(PendingAttachment {
            id: "att_2".to_string(),
            name: "vacation.webp".to_string(),
            media_type: "image/webp".to_string(),
            size: 2 * 1024 * 1024,
        });
        app
    }

    #[test]
    fn chip_dock_height_reflects_rows_and_hides_without_chips() {
        let app = app_with_chips();
        // Width 100 fits both chips on one row.
        assert_eq!(attachment_dock_height(&app, 100), 1);
        let empty = App::new(
            "/tmp".to_string(),
            crate::transport::test_pair().unwrap().0,
            json!({}),
        );
        assert_eq!(attachment_dock_height(&empty, 100), 0);
    }

    #[test]
    fn chips_render_names_and_sizes_above_composer() {
        let mut app = app_with_chips();
        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal.draw(|frame| draw(frame, &mut app)).expect("draw");
        let joined: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(joined.contains("photo.png"));
        assert!(joined.contains("128KB"));
        assert!(joined.contains("vacation.webp"));
        assert!(joined.contains("2.0MB"));
        assert!(joined.contains("📎"));
    }
}

#[cfg(test)]
mod compact_strip_tests {
    use super::*;
    use ratatui::{backend::TestBackend, Terminal};
    use serde_json::json;

    fn app_with_compact(
        phase: &str,
        output_tokens: Option<u64>,
        source_tokens: Option<u64>,
    ) -> App {
        let (writer, _reader) = crate::transport::test_pair().expect("unix socket pair");
        let mut app = App::new("/tmp".to_string(), writer, json!({}));
        app.compact = Some(crate::model::CompactProgressState {
            phase: phase.to_string(),
            text: "working".to_string(),
            source_tokens,
            output_tokens,
            updated_at: Instant::now(),
        });
        app
    }

    #[test]
    fn percent_is_bounded_approximate_and_only_hits_100_on_done() {
        assert_eq!(compact_progress_percent("start", None, None), 8);
        assert_eq!(compact_progress_percent("done", None, None), 100);
        let p0 = compact_progress_percent("summarizing", Some(0), Some(10_000));
        let p1 = compact_progress_percent("summarizing", Some(500), Some(10_000));
        let p2 = compact_progress_percent("summarizing", Some(100_000), Some(10_000));
        assert!(
            p0 < p1,
            "observed output must move the estimate: {p0} vs {p1}"
        );
        assert!(p1 <= 90, "summarizing must never claim completion: {p1}");
        assert_eq!(p2, 90, "over-budget output caps below 100");
        assert!(compact_progress_percent("summarizing", Some(10), None) <= 90);
        assert_eq!(
            compact_progress_percent("failed", Some(900), Some(10_000)),
            0
        );
    }

    #[test]
    fn bar_has_exact_width_and_filled_cells() {
        let bar = compact_bar(50, 10);
        assert_eq!(bar.chars().count(), 10);
        assert_eq!(bar.chars().filter(|c| *c == '█').count(), 5);
        assert_eq!(compact_bar(100, 8).chars().filter(|c| *c == '█').count(), 8);
        assert!(compact_bar(0, 6).chars().all(|c| c == '░'));
    }

    #[test]
    fn compact_strip_renders_percentage_and_observed_tokens() {
        let mut app = app_with_compact("summarizing", Some(1_200), Some(12_000));
        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal
            .draw(|frame| draw(frame, &mut app))
            .expect("draw compact strip");
        let buffer_text: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(
            buffer_text.contains("Compacting"),
            "label missing: {buffer_text}"
        );
        assert!(buffer_text.contains("~"), "approximate marker missing");
        assert!(buffer_text.contains("%"), "percent missing");
        assert!(
            buffer_text.contains("1.20k"),
            "observed output tokens missing"
        );
    }

    #[test]
    fn compact_done_row_is_rendered_in_transcript() {
        let mut app = app_with_compact("done", None, None);
        // The model layer turns done into a row and clears the strip; emulate it.
        app.compact = None;
        app.push_line(
            "✓ Compaction complete — compacted through event #16",
            Tone::Ok,
        );
        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal
            .draw(|frame| draw(frame, &mut app))
            .expect("draw done row");
        let buffer_text: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(buffer_text.contains("Compaction complete"));
        assert!(buffer_text.contains("#16"));
    }
}

#[cfg(test)]
mod command_menu_tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;
    use serde_json::json;

    #[test]
    fn status_lines_wrap_and_are_capped_to_three_rows() {
        let menu = json!({"lines": ["abcdefghij", "second status"]});
        assert_eq!(
            menu_status_lines(&menu, 4),
            vec!["abcd".to_string(), "efgh".to_string(), "ij".to_string()]
        );
    }

    #[test]
    fn renders_status_lines_loading_spinner_and_tone() {
        let mut app = App::new("/tmp".to_string(), Vec::new(), json!({}));
        app.tick = 0;
        app.command_menu = Some(json!({
            "title": "Models",
            "lines": ["Provider refresh is running", "Second status line"],
            "items": [
                {"label": "Loading model", "tone": "ok", "loading": true},
                {"label": "Broken provider", "tone": "error", "detail": "boom"}
            ]
        }));

        let mut terminal = Terminal::new(TestBackend::new(120, 40)).expect("terminal");
        terminal
            .draw(|frame| draw(frame, &mut app))
            .expect("draw command menu");

        let buffer = terminal.backend().buffer();
        let buffer_text: String = buffer.content.iter().map(|cell| cell.symbol()).collect();
        assert!(buffer_text.contains("Provider refresh is running"));
        assert!(buffer_text.contains("Second status line"));
        assert!(buffer_text.contains("Loading model"));
        assert!(buffer_text.contains("Broken provider"));
        assert!(buffer_text.contains("boom"));
        assert!(buffer_text.contains("r reload"));
        assert!(buffer
            .content
            .iter()
            .any(|cell| { cell.symbol() == SPINNER[0] && cell.fg == Color::Cyan }));
        assert!(buffer
            .content
            .iter()
            .any(|cell| { cell.symbol() == "B" && cell.fg == Color::Red }));
    }

    #[test]
    fn short_menu_keeps_footer_and_item_without_panic() {
        let mut app = App::new("/tmp".to_string(), Vec::new(), json!({}));
        app.command_menu = Some(json!({
            "lines": ["one", "two", "three"],
            "items": [{"label": "Alpha", "tone": "warn"}]
        }));

        let mut terminal = Terminal::new(TestBackend::new(60, 6)).expect("terminal");
        terminal
            .draw(|frame| draw_command_menu(frame, &mut app, Rect::new(0, 0, 60, 6)))
            .expect("draw short command menu");

        let buffer_text: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(buffer_text.contains("r reload"));
    }
}
