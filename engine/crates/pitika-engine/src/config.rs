//! The `START` message: session parameters chosen by the PitikaConsole server.

use serde_json::{Map, Value};
use std::fmt;
use std::time::Duration;

/// Parsed `START` JSON. The password is kept out of `Debug` output.
// dpi is used by the RDP module (E3).
#[allow(dead_code)]
#[derive(Clone)]
pub struct StartConfig {
    pub protocol: String,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    pub width: u16,
    pub height: u16,
    pub dpi: u16,
    pub cols: u16,
    pub rows: u16,
    pub connect_timeout: Duration,
    /// E4: send screen pixels compressed (RECT_ZLIB); the browser must understand it.
    pub compress: bool,
    /// Protocol-specific options (already validated by the server).
    pub options: Map<String, Value>,
}

impl fmt::Debug for StartConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StartConfig")
            .field("protocol", &self.protocol)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username.as_ref().map(|_| "<set>"))
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .field("width", &self.width)
            .field("height", &self.height)
            .finish()
    }
}

fn clamp_u16(value: Option<&Value>, default: u16, min: u16, max: u16) -> u16 {
    let n = value.and_then(Value::as_u64).unwrap_or(u64::from(default));
    n.clamp(u64::from(min), u64::from(max)) as u16
}

fn opt_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

impl StartConfig {
    pub fn parse(json: &str) -> Result<StartConfig, String> {
        let value: Value =
            serde_json::from_str(json).map_err(|_| "START is not valid JSON".to_owned())?;
        let obj = value.as_object().ok_or("START must be a JSON object")?;
        let version = obj.get("v").and_then(Value::as_u64).unwrap_or(0);
        if version != u64::from(pitika_protocol::PROTOCOL_VERSION) {
            return Err(format!(
                "protocol version {version} is not supported (this engine speaks {})",
                pitika_protocol::PROTOCOL_VERSION
            ));
        }
        let protocol = opt_string(obj.get("protocol")).ok_or("START has no protocol")?;
        let host = opt_string(obj.get("host")).unwrap_or_default();
        let port = obj.get("port").and_then(Value::as_u64).unwrap_or(0);
        let port = u16::try_from(port).map_err(|_| "port out of range".to_owned())?;
        let timeout_ms = obj
            .get("connectTimeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(15_000);
        Ok(StartConfig {
            protocol,
            host,
            port,
            username: opt_string(obj.get("username")),
            password: opt_string(obj.get("password")),
            width: clamp_u16(obj.get("width"), 1024, 64, 8192),
            height: clamp_u16(obj.get("height"), 768, 64, 8192),
            dpi: clamp_u16(obj.get("dpi"), 96, 48, 480),
            cols: clamp_u16(obj.get("cols"), 80, 1, 1000),
            rows: clamp_u16(obj.get("rows"), 24, 1, 500),
            connect_timeout: Duration::from_millis(timeout_ms.clamp(1_000, 300_000)),
            compress: obj.get("compress").and_then(Value::as_bool) == Some(true),
            options: obj
                .get("options")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default(),
        })
    }

    pub fn option_str(&self, key: &str) -> Option<&str> {
        self.options
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_clamps() {
        let c = StartConfig::parse(
            r#"{"v":1,"protocol":"demo","width":99999,"height":10,"password":"s3cret","options":{"terminalType":"vt100"}}"#,
        )
        .unwrap();
        assert_eq!(c.protocol, "demo");
        assert_eq!((c.width, c.height), (8192, 64));
        assert_eq!(c.option_str("terminalType"), Some("vt100"));
        let debug = format!("{c:?}");
        assert!(!debug.contains("s3cret"));
    }

    #[test]
    fn rejects_wrong_version_and_garbage() {
        assert!(StartConfig::parse(r#"{"v":2,"protocol":"demo"}"#).is_err());
        assert!(StartConfig::parse("nope").is_err());
        assert!(StartConfig::parse(r#"{"v":1}"#).is_err());
        assert!(StartConfig::parse(r#"{"v":1,"protocol":"telnet","port":70000}"#).is_err());
    }
}
