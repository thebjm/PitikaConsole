//! Handshake tests against small scripted FAKE RFB servers (threads on localhost). Real-server
//! checks (TigerVNC, x11vnc) are run with `engine/scripts/vnc_check.py`; see docs/ENGINE_CI.md.

use super::*;
use std::net::TcpListener;

fn config(port: u16, password: Option<&str>, options: serde_json::Value) -> StartConfig {
    let mut start = serde_json::json!({
        "v": 1, "protocol": "vnc", "host": "127.0.0.1", "port": port,
        "width": 800, "height": 600, "connectTimeoutMs": 3000, "options": options,
    });
    if let Some(p) = password {
        start["password"] = serde_json::Value::from(p);
    }
    StartConfig::parse(&start.to_string()).expect("start")
}

fn server_init(name: &str) -> Vec<u8> {
    let mut m = Vec::new();
    m.extend_from_slice(&640u16.to_be_bytes());
    m.extend_from_slice(&480u16.to_be_bytes());
    m.extend_from_slice(&PixelFormat::for_depth(24).encode());
    m.extend_from_slice(&(name.len() as u32).to_be_bytes());
    m.extend_from_slice(name.as_bytes());
    m
}

/// Runs `script` as the fake server on one accepted connection and the handshake as client.
fn run_fake<F>(
    password: Option<&str>,
    options: serde_json::Value,
    script: F,
) -> Result<ServerInit, SessionError>
where
    F: FnOnce(&mut TcpStream) + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        script(&mut s);
    });
    let cfg = config(port, password, options);
    let opts = VncOptions::from(&cfg);
    let tcp = crate::telnet::connect(&cfg)?;
    tcp.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let result = handshake(Transport::Plain(tcp), &cfg, &opts).map(|(_, init, _, _)| init);
    server.join().unwrap();
    result
}

fn read_n(s: &mut TcpStream, n: usize) -> Vec<u8> {
    let mut b = vec![0; n];
    s.read_exact(&mut b).unwrap();
    b
}

#[test]
fn fake_38_none() {
    let init = run_fake(None, serde_json::json!({}), |s| {
        s.write_all(b"RFB 003.008\n").unwrap();
        assert_eq!(read_n(s, 12), b"RFB 003.008\n");
        s.write_all(&[2, security::VNC_AUTH, security::NONE])
            .unwrap();
        assert_eq!(read_n(s, 1), [security::NONE]);
        s.write_all(&0u32.to_be_bytes()).unwrap();
        assert_eq!(read_n(s, 1), [1]); // shared
        s.write_all(&server_init("fake")).unwrap();
    })
    .unwrap();
    assert_eq!((init.width, init.height, init.minor), (640, 480, 8));
    assert_eq!(init.security, "None");
}

#[test]
fn fake_33_vnc_auth_sends_the_des_response() {
    let challenge = [9u8; 16];
    let expected = des::vnc_auth_response("pw123456", challenge);
    let init = run_fake(Some("pw123456"), serde_json::json!({}), move |s| {
        s.write_all(b"RFB 003.003\n").unwrap();
        assert_eq!(read_n(s, 12), b"RFB 003.003\n");
        s.write_all(&2u32.to_be_bytes()).unwrap();
        s.write_all(&challenge).unwrap();
        assert_eq!(read_n(s, 16), expected);
        s.write_all(&0u32.to_be_bytes()).unwrap();
        read_n(s, 1);
        s.write_all(&server_init("x")).unwrap();
    })
    .unwrap();
    assert_eq!((init.minor, init.security), (3, "VNC Authentication"));
}

#[test]
fn fake_38_failure_reason_is_shown() {
    let err = run_fake(Some("bad"), serde_json::json!({}), |s| {
        s.write_all(b"RFB 003.008\n").unwrap();
        read_n(s, 12);
        s.write_all(&[1, security::VNC_AUTH]).unwrap();
        read_n(s, 1);
        s.write_all(&[0u8; 16]).unwrap();
        read_n(s, 16);
        s.write_all(&1u32.to_be_bytes()).unwrap();
        let reason = b"Authentication failure";
        s.write_all(&(reason.len() as u32).to_be_bytes()).unwrap();
        s.write_all(reason).unwrap();
    })
    .unwrap_err();
    assert_eq!(err.code, "auth_failed");
    assert!(err.message.contains("Authentication failure"));
}

#[test]
fn fake_version_is_capped_by_option_and_password_is_required() {
    let init = run_fake(None, serde_json::json!({"rfbVersion": "3.7"}), |s| {
        s.write_all(b"RFB 003.008\n").unwrap();
        assert_eq!(read_n(s, 12), b"RFB 003.007\n");
        s.write_all(&[1, security::NONE]).unwrap();
        read_n(s, 1);
        // 3.7 sends no SecurityResult after None.
        read_n(s, 1);
        s.write_all(&server_init("")).unwrap();
    })
    .unwrap();
    assert_eq!(init.minor, 7);

    let err = run_fake(None, serde_json::json!({}), |s| {
        s.write_all(b"RFB 003.008\n").unwrap();
        read_n(s, 12);
        s.write_all(&[1, security::VNC_AUTH]).unwrap();
        read_n(s, 1);
        s.write_all(&[0u8; 16]).unwrap();
    })
    .unwrap_err();
    assert_eq!(err.code, "password_required");
}

#[test]
fn fake_plain_vencrypt_without_tls_is_refused() {
    let err = run_fake(Some("pw"), serde_json::json!({}), |s| {
        s.write_all(b"RFB 003.008\n").unwrap();
        read_n(s, 12);
        s.write_all(&[1, security::VENCRYPT]).unwrap();
        read_n(s, 1);
        s.write_all(&[0, 2]).unwrap();
        read_n(s, 2);
        s.write_all(&[0, 1]).unwrap();
        s.write_all(&security::PLAIN.to_be_bytes()).unwrap();
        let _ = s.read(&mut [0u8; 8]);
    })
    .unwrap_err();
    assert_eq!(err.code, "unsupported_security");
    assert!(err.message.contains("without encryption"));
}

#[test]
fn not_a_vnc_server() {
    let err = run_fake(None, serde_json::json!({}), |s| {
        s.write_all(b"SSH-2.0-xx\r\n").unwrap();
    })
    .unwrap_err();
    assert_eq!(err.code, "protocol");
}

#[test]
fn client_messages_have_the_rfc_layout() {
    assert_eq!(key_event(true, 0xff0d), [4, 1, 0, 0, 0, 0, 0xff, 0x0d]);
    assert_eq!(pointer_event(5, 1, 2), [5, 5, 0, 1, 0, 2]);
    assert_eq!(
        update_request(true, 640, 480),
        [3, 1, 0, 0, 0, 0, 2, 128, 1, 224]
    );
    assert_eq!(button_mask(buttons::LEFT | buttons::RIGHT), 5);
    let m = set_desktop_size(
        1280,
        720,
        &[Screen {
            id: 7,
            x: 0,
            y: 0,
            w: 1,
            h: 1,
            flags: 0,
        }],
    );
    assert_eq!(m.len(), 8 + 16);
    assert_eq!(&m[8..12], &7u32.to_be_bytes());
    let e = set_encodings(&[encoding::RAW, encoding::CURSOR]);
    assert_eq!(&e[..4], &[2, 0, 0, 2]);
}
