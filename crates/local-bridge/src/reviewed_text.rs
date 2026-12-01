//! A native caller can review one text request before handing it to an adapter.
//! Legacy Agent inventory is not evidence of a wire-level request hook.
use crate::agent_health::Workspace;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TextPreview {
    pub adapter: String,
    pub transport_version: String,
    pub model: String,
    pub destination: String,
    pub payload: String,
}

pub struct PreparedText {
    preview: TextPreview,
    sdk: PathBuf,
}

fn executable_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<_> = std::env::var_os("PATH")
        .map(|v| std::env::split_paths(&v).collect())
        .unwrap_or_default();
    if cfg!(target_os = "macos") {
        dirs.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
    }
    dirs
}

fn reviewed_node_path() -> Option<PathBuf> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    executable_dirs()
        .into_iter()
        .filter_map(|dir| dir.join(name).canonicalize().ok())
        .find(|path| path.is_file())
}

fn pi_sdk() -> Option<(PathBuf, String)> {
    for dir in executable_dirs() {
        let Ok(exe) = dir.join("pi").canonicalize() else {
            continue;
        };
        for root in exe.ancestors().skip(1).take(6) {
            let package = root.join("node_modules/@earendil-works/pi-ai");
            let pkg = |p: &Path| {
                fs::read(p.join("package.json"))
                    .ok()
                    .and_then(|v| serde_json::from_slice::<Value>(&v).ok())
            };
            let Some(manifest) = pkg(root) else { continue };
            if manifest["name"] != "@earendil-works/pi-coding-agent" {
                continue;
            }
            let Some(dependency) = pkg(&package) else {
                continue;
            };
            let Some(version) = dependency["version"].as_str() else {
                continue;
            };
            let entry = package.join("dist/api/openai-completions.js");
            // This release was tested with the SDK's onPayload and fetch hooks.
            if dependency["name"] == "@earendil-works/pi-ai"
                && version == "1.6.0"
                && entry.is_file()
            {
                return Some((entry, version.to_string()));
            }
        }
    }
    None
}

pub fn has_reviewed_pi_transport() -> bool {
    pi_sdk().is_some() && reviewed_node_path().is_some()
}

pub fn prepare(agent: &str, port: u16, model: &str, prompt: &str) -> Result<PreparedText> {
    if agent != "pi" {
        bail!("adapter has no verified request preview");
    }
    if port == 0
        || model.trim().is_empty()
        || model.len() > 200
        || model.chars().any(char::is_control)
        || prompt.trim().is_empty()
        || prompt.len() > 65536
        || prompt.contains('\0')
    {
        bail!("invalid text request");
    }
    let (sdk, version) = pi_sdk().context("verified Pi text transport is not installed")?;
    let preview = TextPreview {
        adapter: agent.into(),
        transport_version: version,
        model: model.into(),
        destination: format!("http://127.0.0.1:{port}/v1/chat/completions?autoload=false"),
        payload: serde_json::to_string(
            &json!({"model":model,"messages":[{"role":"user","content":prompt}],
            "stream":true,"max_tokens":1024,"tools":[],"store":false,"cache_prompt":false}),
        )?,
    };
    Ok(PreparedText { preview, sdk })
}

impl PreparedText {
    pub fn preview(&self) -> &TextPreview {
        &self.preview
    }
    /// Consumes this plan. The caller binds its approval to its own account,
    /// conversation and source revision. No model/provider fallback is allowed.
    pub fn execute(self, approved: &TextPreview) -> Result<String> {
        if approved != &self.preview {
            bail!("approved receiver or request changed");
        }
        let tmp = Workspace::new()?;
        let worker = tmp.0.join("reviewed-pi.mjs");
        fs::write(
            &worker,
            include_bytes!("../../../scripts/reviewed-text/pi.mjs"),
        )?;
        let node = reviewed_node_path().context("Node executable unavailable")?;
        let mut cmd = Command::new(node);
        cmd.arg(&worker)
            .arg(&self.sdk)
            .env_clear()
            .env("HOME", &tmp.0)
            .env("PI_OFFLINE", "1")
            .env("TMPDIR", &tmp.0)
            .current_dir(&tmp.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = cmd.spawn().context("Pi SDK worker unavailable")?;
        let result = (|| -> Result<String> {
            child
                .stdin
                .take()
                .context("missing worker input")?
                .write_all(&serde_json::to_vec(&self.preview)?)?;
            let mut output = vec![];
            child
                .stdout
                .take()
                .context("missing worker output")?
                .take(65537)
                .read_to_end(&mut output)?;
            if output.len() > 65536 || !child.wait()?.success() {
                bail!("Pi turn not verified");
            }
            let text = String::from_utf8(output)?;
            if text.trim().is_empty() {
                bail!("empty Pi reply");
            }
            Ok(text)
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unverified_adapters_never_receive_a_plan() {
        for agent in ["codex", "workbuddy", "unknown"] {
            assert!(prepare(agent, 1234, "synthetic", "ordinary").is_err());
        }
    }
}
