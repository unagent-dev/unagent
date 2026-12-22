use std::error::Error;
use std::io::{BufRead, BufReader, Write};

use serde_json::{json, Value};

use crate::transport::{self, Stream};

pub type RpcResult<T> = Result<T, Box<dyn Error>>;

/// Performs one newline-delimited JSON-RPC request and waits for its response.
/// Startup is sequential; after attach the notification reader owns the BufReader.
pub fn request<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    id: u64,
    method: &str,
    params: Value,
) -> RpcResult<(Value, Vec<Value>)> {
    writer.write_all(
        format!(
            "{}\n",
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
        )
        .as_bytes(),
    )?;
    writer.flush()?;

    let mut notifications = Vec::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Err("daemon closed during RPC setup".into());
        }
        let message: Value = match serde_json::from_str(line.trim()) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if message.get("id").and_then(Value::as_u64) != Some(id) {
            // The daemon subscribes during attach and may emit before the RPC
            // response arrives. Keep these for ordered post-attach handling.
            if message.get("method").is_some() {
                notifications.push(message);
            }
            continue;
        }
        if let Some(error) = message.get("error") {
            let detail = error
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| error.to_string());
            return Err(format!("RPC {method} failed: {detail}").into());
        }
        let result = message.get("result").cloned().unwrap_or(Value::Null);
        return Ok((result, notifications));
    }
}

pub fn connect(socket_path: &str) -> RpcResult<(BufReader<Stream>, Stream)> {
    Ok(transport::connect_endpoint(socket_path)?)
}

pub fn initialize<R: BufRead, W: Write>(reader: &mut R, writer: &mut W) -> RpcResult<Value> {
    let (result, _notifications) = request(
        reader,
        writer,
        1,
        "initialize",
        json!({"protocolVersion": 1, "client": {"name": "unagent-ratatui"}, "capabilities": []}),
    )?;
    Ok(result)
}

/// Approval host preset behind the `--yolo` launch flag.
///
/// The default `--yolo` flavor is the Claude-recommended sandboxed autonomy:
/// no prompts, but the shell stays in the OS sandbox and file tools stay in
/// the workspace. `sandboxed = false` is the bare-metal bypassPermissions
/// flavor (whole-machine access); the critical-path rm guard still applies.
pub fn yolo_approval(sandboxed: bool) -> Value {
    if sandboxed {
        json!({"mode": "allow-all", "sandbox": "on", "fsScope": "workspace"})
    } else {
        json!({"mode": "allow-all"})
    }
}

pub fn attach<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    cwd: &str,
    session_id: Option<&str>,
    after_seq: u64,
    approval: Option<Value>,
) -> RpcResult<(Value, Vec<Value>)> {
    let mut params = match session_id {
        Some(id) => json!({"sessionId": id, "afterSeq": after_seq}),
        None => json!({"cwd": cwd}),
    };
    if let Some(policy) = approval {
        params["approval"] = policy;
    }
    let method = if session_id.is_some() {
        "session.resume"
    } else {
        "session.create"
    };
    request(reader, writer, 2, method, params)
}

#[cfg(test)]
mod tests {
    use std::thread;

    use super::*;

    #[test]
    fn attach_resumes_after_seq_and_buffers_notifications_before_response() {
        let (client, mut server) = crate::transport::test_pair().expect("unix socket pair");
        let server_thread = thread::spawn(move || {
            let mut reader = BufReader::new(server.try_clone().expect("server clone"));
            let mut line = String::new();
            reader.read_line(&mut line).expect("read attach");
            let request: Value = serde_json::from_str(line.trim()).expect("request json");
            assert_eq!(request["method"], "session.resume");
            assert_eq!(request["params"]["sessionId"], "session-1");
            assert_eq!(request["params"]["afterSeq"], 42);

            server
                .write_all(
                    format!(
                        "{}\n",
                        json!({"method": "session.event", "params": {"event": {"seq": 43}}})
                    )
                    .as_bytes(),
                )
                .expect("write notification");
            server
                .write_all(
                    format!(
                        "{}\n",
                        json!({"jsonrpc": "2.0", "id": 2, "result": {"sessionId": "session-1"}})
                    )
                    .as_bytes(),
                )
                .expect("write response");
        });

        let mut reader = BufReader::new(client.try_clone().expect("client clone"));
        let mut writer = client;
        let (attach, pending) = attach(
            &mut reader,
            &mut writer,
            "/tmp",
            Some("session-1"),
            42,
            None,
        )
        .expect("attach result");

        assert_eq!(attach["sessionId"], "session-1");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0]["method"], "session.event");
        server_thread.join().expect("server thread");
    }

    #[test]
    fn yolo_presets_match_the_two_isolation_flavors() {
        assert_eq!(
            yolo_approval(true),
            json!({"mode": "allow-all", "sandbox": "on", "fsScope": "workspace"})
        );
        assert_eq!(yolo_approval(false), json!({"mode": "allow-all"}));
    }

    #[test]
    fn attach_create_includes_approval_when_provided() {
        let (client, mut server) = crate::transport::test_pair().expect("unix socket pair");
        let server_thread = thread::spawn(move || {
            let mut reader = BufReader::new(server.try_clone().expect("server clone"));
            let mut line = String::new();
            reader.read_line(&mut line).expect("read attach");
            let request: Value = serde_json::from_str(line.trim()).expect("request json");
            assert_eq!(request["method"], "session.create");
            assert_eq!(request["params"]["cwd"], "/tmp");
            assert_eq!(request["params"]["approval"]["sandbox"], "on");
            server
                .write_all(
                    format!(
                        "{}\n",
                        json!({"jsonrpc": "2.0", "id": 2, "result": {"sessionId": "s"}})
                    )
                    .as_bytes(),
                )
                .expect("write response");
        });
        let mut reader = BufReader::new(client.try_clone().expect("client clone"));
        let mut writer = client;
        let _ = attach(
            &mut reader,
            &mut writer,
            "/tmp",
            None,
            0,
            Some(yolo_approval(true)),
        )
        .expect("attach result");
        server_thread.join().expect("server thread");
    }
}
