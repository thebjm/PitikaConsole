//! The IronRDP backend (phase E3): the Microsoft RDP protocol through the IronRDP crates
//! (MIT OR Apache-2.0), used as a library. Everything around it (sign-in options, TLS policy,
//! display messages, keys, mouse, clipboard, resize, flow control) is PitikaEngine's own code.
//!
//! One thread runs the session: it reads server PDUs with a short socket timeout and handles
//! browser input in between, so no lock is needed around the TLS stream.
//!
//! Screen updates are drawn into IronRDP's decoded image first; changed areas are then sent to
//! the browser as raw RGBA rectangles. While the browser is more than [`FRAME_WINDOW`] frames
//! behind, changes keep accumulating and go out together once it catches up (slow links get
//! fewer, larger updates instead of an ever-growing queue).

use super::audio::AudioOut;
use super::clipboard::{self, ClipEvent, ClipQueue, QueueBackend};
use super::keys::{self, RdpKey};
use super::tls::{self, TlsSetupError};
use super::RdpBackend;
use crate::config::StartConfig;
use crate::output::Output;
use crate::session::SessionError;
use ironrdp_blocking::Framed;
use ironrdp_cliprdr::pdu::{ClipboardFormat, ClipboardFormatId, FormatDataResponse};
use ironrdp_cliprdr::CliprdrClient;
use ironrdp_connector::connection_activation::{
    ConnectionActivationFactory, ConnectionActivationState,
};
use ironrdp_connector::sspi::network_client::NetworkClient;
use ironrdp_connector::sspi::NetworkRequest;
use ironrdp_connector::{
    ClientConnector, ConnectionOutcome, ConnectorErrorKind, Credentials, DesktopSize, Sequence,
    ServerName,
};
use ironrdp_core::WriteBuf;
use ironrdp_displaycontrol::client::DisplayControlClient;
use ironrdp_dvc::DrdynvcClient;
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_pdu::geometry::InclusiveRectangle;
use ironrdp_pdu::input::fast_path::{FastPathInputEvent, KeyboardFlags};
use ironrdp_pdu::input::mouse::PointerFlags;
use ironrdp_pdu::input::mouse_x::PointerXFlags;
use ironrdp_pdu::input::{MousePdu, MouseXPdu};
use ironrdp_pdu::rdp::capability_sets::{MajorPlatformType, RailSupportLevel};
use ironrdp_pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
use ironrdp_rdpdr::backend::noop::NoopRdpdrBackend;
use ironrdp_rdpdr::Rdpdr;
use ironrdp_rdpdr_native::backend::NixRdpdrBackend;
use ironrdp_rdpsnd::client::Rdpsnd;
use ironrdp_session::image::DecodedImage;
use ironrdp_session::{ActiveStage, ActiveStageBuilder, ActiveStageOutput};
use ironrdp_svc::SvcProcessorMessages;
use pitika_protocol::{Message, CLIPBOARD_PNG, CLIPBOARD_TEXT};
use serde_json::Value;
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Frames the browser may be behind before updates are held back (as for VNC).
const FRAME_WINDOW: u32 = 3;
/// How long one poll waits for server data before handling browser input again.
const READ_SLICE: Duration = Duration::from_millis(5);
/// Largest single RECT_RAW payload (the protocol allows 16 MiB per frame).
const MAX_RECT_BYTES: usize = 4 * 1024 * 1024;
/// Above this many separate changed areas, one bounding box is sent instead.
const MAX_DIRTY: usize = 48;
/// How long a resize may take before PitikaEngine assumes the server changed its desktop without
/// telling the client (no Deactivation-Reactivation, seen with xrdp 0.9) and puts it back.
const RESIZE_CONFIRM: Duration = Duration::from_secs(4);
/// A Display Control resize the server has not confirmed yet.
#[derive(Debug, Clone, Copy)]
struct PendingResize {
    asked: Instant,
    from: (u16, u16),
    to: (u16, u16),
}

/// Display Control limits ([MS-RDPEDISP] 2.2.2.2.1).
const MIN_SIZE: u16 = 200;
const MAX_SIZE: u16 = 8192;

type Tls = rustls::StreamOwned<rustls::ClientConnection, TcpStream>;

/// How the connection may be secured (the connection's "Security mode").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Security {
    /// Let the server choose between NLA and TLS.
    Any,
    /// NLA (CredSSP over TLS) only.
    Nla,
    /// TLS only (sign-in on the remote screen, or automatic with the saved password).
    Tls,
}

/// The START options the RDP backend understands (see docs/ENGINE_PROTOCOL.md).
#[derive(Debug, Clone)]
pub struct RdpOptions {
    pub security: Security,
    pub ignore_cert: bool,
    pub cert_tofu: bool,
    pub domain: Option<String>,
    pub resize: bool,
    pub color_depth: u32,
    pub clipboard: bool,
    pub read_only: bool,
    pub performance: PerformanceFlags,
    /// E4: the shared drive: (folder on this machine, name shown in Windows).
    pub drive: Option<(String, String)>,
    /// E4: play the remote computer's sound in the browser.
    pub audio: bool,
    /// Ask for the administrative console session, like `mstsc /admin` (see
    /// [`console_cluster_data`]).
    pub console: bool,
}

fn flag(config: &StartConfig, key: &str) -> Option<bool> {
    config.options.get(key).and_then(Value::as_bool)
}

impl RdpOptions {
    pub fn parse(config: &StartConfig) -> Result<RdpOptions, SessionError> {
        let security = match config.option_str("security").unwrap_or("any") {
            "any" => Security::Any,
            "nla" => Security::Nla,
            "tls" => Security::Tls,
            "rdp" => {
                return Err(SessionError::new(
                    "security_unsupported",
                    "Security mode \"RDP\" (old Standard RDP Security) is not available on \
                     PitikaEngine. Choose Any, NLA or TLS, or set the connection's Engine to \
                     Classic.",
                ))
            }
            other => {
                return Err(SessionError::new(
                    "bad_start",
                    format!("Unknown RDP security mode \"{other}\"."),
                ))
            }
        };
        let color_depth = match config.options.get("colorDepth").and_then(Value::as_u64) {
            Some(d @ (8 | 15 | 16 | 24 | 32)) => d as u32,
            _ => 32,
        };
        let mut performance = PerformanceFlags::empty();
        let mut set =
            |key: &str, default: bool, when_off: PerformanceFlags, when_on: PerformanceFlags| {
                if flag(config, key).unwrap_or(default) {
                    performance |= when_on;
                } else {
                    performance |= when_off;
                }
            };
        let none = PerformanceFlags::empty();
        set(
            "enableWallpaper",
            false,
            PerformanceFlags::DISABLE_WALLPAPER,
            none,
        );
        set(
            "enableTheming",
            false,
            PerformanceFlags::DISABLE_THEMING,
            none,
        );
        set(
            "enableFontSmoothing",
            false,
            none,
            PerformanceFlags::ENABLE_FONT_SMOOTHING,
        );
        set(
            "enableFullWindowDrag",
            false,
            PerformanceFlags::DISABLE_FULLWINDOWDRAG,
            none,
        );
        set(
            "enableDesktopComposition",
            false,
            none,
            PerformanceFlags::ENABLE_DESKTOP_COMPOSITION,
        );
        set(
            "enableMenuAnimations",
            false,
            PerformanceFlags::DISABLE_MENUANIMATIONS,
            none,
        );
        Ok(RdpOptions {
            security,
            ignore_cert: flag(config, "ignoreCert").unwrap_or(false),
            cert_tofu: flag(config, "certTofu").unwrap_or(false),
            domain: config.option_str("domain").map(str::to_owned),
            resize: flag(config, "resize").unwrap_or(true),
            color_depth,
            clipboard: flag(config, "clipboard").unwrap_or(true),
            read_only: flag(config, "readOnly").unwrap_or(false),
            performance,
            drive: config
                .options
                .get("drive")
                .and_then(Value::as_object)
                .and_then(|d| {
                    let path = d.get("path").and_then(Value::as_str)?;
                    let name = d
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("PitikaConsole");
                    (path.starts_with('/') && !name.is_empty() && !name.contains('\0'))
                        .then(|| (path.to_owned(), name.chars().take(64).collect()))
                }),
            audio: flag(config, "audio").unwrap_or(false),
            console: flag(config, "console").unwrap_or(false),
        })
    }
}

/// `DOMAIN\user` → (`user`, `DOMAIN`) when no separate domain was given. `user@domain` (UPN) is
/// passed through unchanged; Windows accepts it as the user name.
pub fn split_user(username: &str, domain: Option<&str>) -> (String, Option<String>) {
    if let Some(domain) = domain.filter(|d| !d.trim().is_empty()) {
        return (username.to_owned(), Some(domain.trim().to_owned()));
    }
    match username.split_once('\\') {
        Some((d, u)) if !d.is_empty() && !u.is_empty() => (u.to_owned(), Some(d.to_owned())),
        _ => (username.to_owned(), None),
    }
}

/// Desktop sizes RDP accepts: even width, within the Display Control limits.
pub fn fit_size(width: u16, height: u16) -> (u16, u16) {
    let w = width.clamp(MIN_SIZE, MAX_SIZE) & !1;
    let h = height.clamp(MIN_SIZE, MAX_SIZE);
    (w, h)
}

/// Kerberos would need a KDC reachable from the engine; PitikaEngine signs in with NTLM
/// (inside NLA), so any request for the network is refused and sspi falls back to NTLM.
struct NoNetwork;

impl NetworkClient for NoNetwork {
    fn send(&self, _request: &NetworkRequest) -> ironrdp_connector::sspi::Result<Vec<u8>> {
        Err(ironrdp_connector::sspi::Error::new(
            ironrdp_connector::sspi::ErrorKind::NoAuthenticatingAuthority,
            "Kerberos is not used by PitikaEngine",
        ))
    }
}

fn is_timeout(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
    )
}

fn net_lost(_: io::Error) -> SessionError {
    SessionError::new(
        "connection_lost",
        "The connection to the computer was lost.",
    )
}

fn output_closed(error: io::Error) -> SessionError {
    SessionError::new(
        "output_closed",
        format!("Could not reach the server: {error}"),
    )
}

fn session_error(error: impl std::fmt::Display) -> SessionError {
    SessionError::new("protocol", format!("RDP error: {error}"))
}

/// A clear message for a failed RDP connection sequence.
fn connect_error(error: &ironrdp_connector::ConnectorError, security: Security) -> SessionError {
    match error.kind() {
        ConnectorErrorKind::Credssp(e) => {
            use ironrdp_connector::sspi::ErrorKind as K;
            match e.error_type {
                K::LogonDenied
                | K::UnknownCredentials
                | K::NoCredentials
                | K::WrongCredentialHandle
                | K::IncompleteCredentials => SessionError::new(
                    "auth_failed",
                    "Sign-in failed: the computer rejected the user name or password (NLA).",
                ),
                kind => SessionError::new(
                    "auth_failed",
                    format!(
                        "Sign-in (NLA) failed: {kind:?}. Check the user name, password and domain."
                    ),
                ),
            }
        }
        ConnectorErrorKind::AccessDenied => SessionError::new(
            "auth_failed",
            "The computer refused the sign-in (access denied).",
        ),
        ConnectorErrorKind::Negotiation(failure) => {
            let hint = match security {
                Security::Nla => " Try Security mode Any or TLS.",
                Security::Tls => " Try Security mode Any or NLA.",
                Security::Any => "",
            };
            SessionError::new(
                "security_unsupported",
                format!("The computer did not accept the security settings ({failure}).{hint}"),
            )
        }
        // The server picked a protocol we did not offer, e.g. Standard RDP Security only.
        _ if error.to_string().contains("server selected") => SessionError::new(
            "security_unsupported",
            format!(
                "The computer did not accept the security settings ({error}). Try Security mode \
                 Any; PitikaEngine does not offer Standard RDP Security."
            ),
        ),
        _ => SessionError::new(
            "connect_failed",
            format!("The RDP connection could not be set up: {error}"),
        ),
    }
}

/// Reads with a deadline through short socket timeouts (used outside the active session).
fn until<T>(deadline: Instant, mut f: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    loop {
        match f() {
            Err(e) if is_timeout(&e) && Instant::now() < deadline => continue,
            other => return other,
        }
    }
}

/// A TLS stream whose reads time out like the socket below it.
struct Conn(Tls);

impl Read for Conn {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf)
    }
}

impl Write for Conn {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

struct Session {
    framed: Framed<Conn>,
    stage: ActiveStage,
    image: DecodedImage,
    /// The desktop size the browser knows. The image can be larger while a resize is pending
    /// (see `resize`).
    size: (u16, u16),
    activation: ConnectionActivationFactory,
    connect_timeout: Duration,
    dirty: Vec<InclusiveRectangle>,
    frame: u32,
    acked: u32,
    buttons: u8,
    clip: Option<ClipQueue>,
    local: Option<LocalClip>,
    /// The shared drive channel is open (deferred file replies are polled).
    drive: bool,
    opts: RdpOptions,
    ended: Option<String>,
    /// A resize was requested at this time, from this desktop size, to this size, and not
    /// confirmed yet.
    resize_pending: Option<PendingResize>,
    /// The server does not confirm resizes: stop asking, the browser scales instead.
    resize_off: bool,
}

/// What the browser last put on the clipboard.
enum LocalClip {
    Text(String),
    /// Ready to hand over as CF_DIB.
    Image(Vec<u8>),
}

#[derive(Default)]
pub struct IronRdp {
    session: Option<Session>,
}

impl IronRdp {
    pub fn new() -> Self {
        IronRdp::default()
    }
}

fn connector_config(
    config: &StartConfig,
    opts: &RdpOptions,
    size: (u16, u16),
) -> ironrdp_connector::Config {
    let (username, domain) = split_user(
        config.username.as_deref().unwrap_or(""),
        opts.domain.as_deref(),
    );
    let password = config.password.clone().unwrap_or_default();
    let autologon = !password.is_empty();
    ironrdp_connector::Config {
        desktop_size: DesktopSize {
            width: size.0,
            height: size.1,
        },
        monitor_layout: None,
        desktop_scale_factor: scale_for(config.dpi),
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: None,
        monitor_extended_layout: None,
        relative_mouse_input: false,
        enable_tls: opts.security != Security::Nla,
        enable_credssp: opts.security != Security::Tls,
        enable_standard_rdp_security: false,
        credentials: Credentials::UsernamePassword { username, password },
        domain,
        client_build: 0,
        client_name: "PITIKAENGINE".to_owned(),
        keyboard_type: ironrdp_pdu::gcc::KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        // 0: the server keeps the remote computer's own keyboard layout; keys arrive as
        // physical scancodes.
        keyboard_layout: 0,
        connection_type: ironrdp_pdu::gcc::ConnectionType::Lan,
        ime_file_name: String::new(),
        bitmap: Some(ironrdp_connector::BitmapConfig {
            lossy_compression: true,
            color_depth: opts.color_depth,
            codecs: ironrdp_pdu::rdp::capability_sets::client_codecs_capabilities(&[])
                .unwrap_or_else(|_| ironrdp_pdu::rdp::capability_sets::BitmapCodecs(Vec::new())),
        }),
        dig_product_id: String::new(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_owned(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: RailSupportLevel::empty(),
        platform: MajorPlatformType::UNIX,
        hardware_id: None,
        request_data: None,
        autologon,
        enable_audio_playback: opts.audio,
        enable_audio_capture: false,
        performance_flags: opts.performance,
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        compression_type: None,
        enable_server_pointer: true,
        pointer_software_rendering: false,
        multitransport_flags: None,
        support_dyn_vc_gfx_protocol: false,
    }
}

/// The Client Cluster Data block ([MS-RDPBCGR] 2.2.1.3.5) that asks for the administrative
/// console session, the way `mstsc /admin` does: `REDIRECTED_SESSIONID_FIELD_VALID` set with
/// `RedirectedSessionID` 0, alongside `REDIRECTION_SUPPORTED` and redirection version 4, which is
/// what Windows clients send. On Windows Server 2003 this is the physical console (session 0); on
/// 2008 and later Windows treats it as an administrative session (no RDS licence used, no
/// Connection Broker redirection). Without the console option no cluster block is sent at all,
/// exactly as before. A redirect the server still sends ends with `redirect_unsupported`.
pub fn console_cluster_data() -> ironrdp_pdu::gcc::ClientClusterData {
    use ironrdp_pdu::gcc::{ClientClusterData, RedirectionFlags, RedirectionVersion};
    ClientClusterData {
        flags: RedirectionFlags::REDIRECTION_SUPPORTED
            | RedirectionFlags::REDIRECTED_SESSION_FIELD_VALID,
        redirection_version: RedirectionVersion::V4,
        redirected_session_id: 0,
    }
}

/// RDP's desktop scale factor (percent) from the browser's DPI; 100 below 120 dpi.
fn scale_for(dpi: u16) -> u32 {
    match dpi {
        0..=119 => 100,
        120..=143 => 125,
        144..=167 => 150,
        168..=191 => 175,
        _ => 200,
    }
}

fn connect(config: &StartConfig, opts: RdpOptions, out: &Output) -> Result<Session, SessionError> {
    let (width, height) = {
        let w = config
            .options
            .get("width")
            .and_then(Value::as_u64)
            .map(|v| v as u16)
            .unwrap_or(config.width);
        let h = config
            .options
            .get("height")
            .and_then(Value::as_u64)
            .map(|v| v as u16)
            .unwrap_or(config.height);
        fit_size(w, h)
    };
    let tcp = crate::telnet::connect(config)?;
    let client_addr = tcp
        .local_addr()
        .map_err(|_| SessionError::new("connect_failed", "Could not use the connection."))?;
    let deadline = Instant::now() + config.connect_timeout.max(Duration::from_secs(5));
    let _ = tcp.set_read_timeout(Some(Duration::from_millis(200)));

    let clip_queue = opts.clipboard.then(ClipQueue::default);
    let mut connector = ClientConnector::new(
        connector_config(config, &opts, (width, height)),
        client_addr,
    );
    if opts.console {
        connector = connector.with_cluster_data(console_cluster_data());
    }
    if let Some(queue) = &clip_queue {
        connector = connector.with_static_channel(CliprdrClient::new(Box::new(QueueBackend::new(
            Arc::clone(queue),
        ))));
    }
    // The shared drive. Windows also expects this device channel before it plays sound over
    // RDPSND, so with sound on and no drive an empty one is opened.
    if let Some((path, name)) = &opts.drive {
        if !std::path::Path::new(path).is_dir() {
            return Err(SessionError::new(
                "drive_failed",
                "The folder for the shared drive is missing on the server.",
            ));
        }
        connector = connector.with_static_channel(
            Rdpdr::new(
                Box::new(NixRdpdrBackend::new(path.clone())),
                "PITIKAENGINE".to_owned(),
            )
            .with_drives(Some(vec![(1, name.clone())])),
        );
    } else if opts.audio {
        connector = connector.with_static_channel(Rdpdr::new(
            Box::new(NoopRdpdrBackend),
            "PITIKAENGINE".to_owned(),
        ));
    }
    if opts.audio {
        connector =
            connector.with_static_channel(Rdpsnd::new(Box::new(AudioOut::new(out.clone()))));
    }
    if opts.resize {
        connector = connector.with_static_channel(
            DrdynvcClient::new()
                .with_dynamic_channel(DisplayControlClient::new(|_| Ok(Vec::new()))),
        );
    }

    let security = opts.security;
    let mut framed = Framed::new(tcp);
    let should_upgrade = ironrdp_blocking::connect_begin(&mut framed, &mut connector)
        .map_err(|e| connect_error(&e, security))?;
    let tcp = framed.into_inner_no_leftover();

    let conn = tls::client(&config.host, !opts.ignore_cert).map_err(|e| match e {
        TlsSetupError::NoRoots => SessionError::new(
            "cert_untrusted",
            "No trusted certificate authorities are installed for PitikaEngine to check the \
             computer's certificate. Tick \"Ignore the server certificate\" on the connection.",
        ),
        TlsSetupError::Other(e) => {
            SessionError::new("tls_failed", format!("Could not set up TLS: {e}"))
        }
    })?;
    let mut stream = rustls::StreamOwned::new(conn, tcp);
    while stream.conn.is_handshaking() {
        if let Err(e) = until(deadline, || stream.conn.complete_io(&mut stream.sock)) {
            return Err(tls_error(&e, &opts));
        }
    }
    let cert = stream
        .conn
        .peer_certificates()
        .and_then(|c| c.first())
        .map(|c| c.as_ref().to_vec())
        .ok_or_else(|| SessionError::new("tls_failed", "The computer sent no TLS certificate."))?;
    let server_public_key = tls::public_key(&cert).ok_or_else(|| {
        SessionError::new(
            "tls_failed",
            "The computer's TLS certificate could not be read.",
        )
    })?;

    let upgraded = ironrdp_blocking::mark_as_upgraded(should_upgrade, &mut connector);
    let mut framed = Framed::new(Conn(stream));
    let outcome = {
        // The connection sequence reads with blocking calls; give it the whole deadline.
        let left = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(1));
        let _ = framed.get_inner().0 .0.sock.set_read_timeout(Some(left));
        ironrdp_blocking::connect_finalize(
            upgraded,
            connector,
            &mut framed,
            &mut NoNetwork,
            ServerName::new(config.host.clone()),
            server_public_key,
            None,
        )
        .map_err(|e| connect_error(&e, security))?
    };
    let result =
        match outcome {
            ConnectionOutcome::Connected(result) => result,
            _ => return Err(SessionError::new(
                "redirect_unsupported",
                "The computer redirected the connection to another server (RD Connection Broker); \
                 PitikaEngine does not follow redirects yet. Use the Classic engine.",
            )),
        };
    let _ = framed
        .get_inner()
        .0
         .0
        .sock
        .set_read_timeout(Some(READ_SLICE));

    let size = result.desktop_size;
    let image = DecodedImage::new(PixelFormat::RgbA32, size.width, size.height);
    let stage = ActiveStageBuilder {
        static_channels: result.static_channels,
        user_channel_id: result.user_channel_id,
        io_channel_id: result.io_channel_id,
        message_channel_id: result.message_channel_id,
        share_id: result.share_id,
        compression_type: result.compression_type,
        enable_server_pointer: result.enable_server_pointer,
        pointer_software_rendering: result.pointer_software_rendering,
    }
    .build();

    out.send(&Message::Ready(
        serde_json::json!({
            "kind": "display",
            "protocol": "rdp",
            "width": size.width,
            "height": size.height,
            "viewOnly": opts.read_only,
        })
        .to_string(),
    ))
    .map_err(output_closed)?;
    out.send(&Message::Size {
        width: size.width,
        height: size.height,
    })
    .map_err(output_closed)?;

    Ok(Session {
        framed,
        stage,
        size: (image.width(), image.height()),
        image,
        activation: result.activation_factory,
        connect_timeout: config.connect_timeout.max(Duration::from_secs(5)),
        dirty: Vec::new(),
        frame: 0,
        acked: 0,
        buttons: 0,
        clip: clip_queue,
        local: None,
        drive: opts.drive.is_some(),
        opts,
        ended: None,
        resize_pending: None,
        resize_off: false,
    })
}

fn tls_error(error: &io::Error, opts: &RdpOptions) -> SessionError {
    let cert_problem = error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>())
        .is_some_and(|e| matches!(e, rustls::Error::InvalidCertificate(_)));
    if cert_problem {
        let tofu = if opts.cert_tofu {
            " PitikaEngine cannot remember a certificate on first use yet; turn on Ignore certificate or set the connection's Engine to Classic."
        } else {
            ""
        };
        return SessionError::new(
            "cert_untrusted",
            format!(
                "The computer's certificate is not trusted ({error}). Tick \"Ignore the server \
                 certificate\" on the connection, as for the Classic engine, or give the computer \
                 a certificate from a trusted authority.{tofu}"
            ),
        );
    }
    if is_timeout(error) {
        return SessionError::new(
            "connect_failed",
            "The computer did not answer the TLS handshake in time.",
        );
    }
    SessionError::new(
        "tls_failed",
        format!("The TLS handshake with the computer failed: {error}"),
    )
}

impl Session {
    fn write(&mut self, bytes: &[u8]) -> Result<(), SessionError> {
        self.framed.write_all(bytes).map_err(net_lost)
    }

    fn mark_dirty(&mut self, rect: InclusiveRectangle) {
        if self.dirty.len() >= MAX_DIRTY {
            let mut all = rect;
            for r in self.dirty.drain(..) {
                all = union(&all, &r);
            }
            self.dirty.push(all);
        } else {
            self.dirty.push(rect);
        }
    }

    fn full_dirty(&mut self) {
        self.dirty.clear();
        let (w, h) = self.size;
        if w > 0 && h > 0 {
            self.dirty.push(InclusiveRectangle {
                left: 0,
                top: 0,
                right: w - 1,
                bottom: h - 1,
            });
        }
    }

    /// Sends the accumulated changes as one frame, if the browser is keeping up.
    fn flush_frame(&mut self, out: &Output) -> Result<(), SessionError> {
        if self.dirty.is_empty() || self.frame.wrapping_sub(self.acked) > FRAME_WINDOW {
            return Ok(());
        }
        let rects = std::mem::take(&mut self.dirty);
        for rect in rects {
            for message in rect_messages(&self.image, &clip(&rect, self.size)) {
                out.send(&message).map_err(output_closed)?;
            }
        }
        self.frame = self.frame.wrapping_add(1);
        out.send(&Message::FrameEnd { frame: self.frame })
            .map_err(output_closed)
    }

    fn handle_outputs(
        &mut self,
        outputs: Vec<ActiveStageOutput>,
        out: &Output,
    ) -> Result<bool, SessionError> {
        for output in outputs {
            match output {
                ActiveStageOutput::ResponseFrame(frame) => self.write(&frame)?,
                ActiveStageOutput::GraphicsUpdate(rect) => {
                    if !self.silent_resize(&rect, out)? {
                        self.mark_dirty(rect);
                    }
                }
                ActiveStageOutput::PointerDefault => out
                    .send(&Message::Cursor {
                        hot_x: 0,
                        hot_y: 0,
                        width: 0,
                        height: 0,
                        rgba: Vec::new(),
                    })
                    .map_err(output_closed)?,
                ActiveStageOutput::PointerHidden => out
                    .send(&Message::Cursor {
                        hot_x: 0,
                        hot_y: 0,
                        width: 1,
                        height: 1,
                        rgba: vec![0, 0, 0, 0],
                    })
                    .map_err(output_closed)?,
                ActiveStageOutput::PointerBitmap(pointer) => {
                    let (w, h) = (pointer.width, pointer.height);
                    if usize::from(w) * usize::from(h) * 4 == pointer.bitmap_data.len()
                        && w > 0
                        && h > 0
                    {
                        out.send(&Message::Cursor {
                            hot_x: pointer.hotspot_x.min(w - 1),
                            hot_y: pointer.hotspot_y.min(h - 1),
                            width: w,
                            height: h,
                            rgba: pointer.bitmap_data.clone(),
                        })
                        .map_err(output_closed)?;
                    }
                }
                ActiveStageOutput::PlaySound(_) => {
                    out.send(&Message::Bell).map_err(output_closed)?
                }
                ActiveStageOutput::Terminate(reason) => {
                    self.ended = Some(format!("The computer ended the session ({reason})."));
                    return Ok(false);
                }
                ActiveStageOutput::DeactivateAll => self.reactivate(out)?,
                ActiveStageOutput::ServerRedirection(_) => {
                    return Err(SessionError::new(
                        "redirect_unsupported",
                        "The computer redirected the session to another server; PitikaEngine \
                         does not follow redirects yet. Use the Classic engine.",
                    ))
                }
                ActiveStageOutput::LogonErrors(info) => {
                    out.log("info", &format!("RDP logon notification: {info:?}"));
                }
                _ => {}
            }
        }
        Ok(true)
    }

    /// The Deactivation-Reactivation Sequence (after a resize, or when the server changes the
    /// desktop): capability exchange again, then a fresh image at the new size.
    fn reactivate(&mut self, out: &Output) -> Result<(), SessionError> {
        let mut sequence = self.activation.create();
        let mut buf = WriteBuf::new();
        let deadline = Instant::now() + self.connect_timeout;
        loop {
            buf.clear();
            let written = if let Some(hint) = sequence.next_pdu_hint() {
                let pdu = until(deadline, || self.framed.read_by_hint(hint)).map_err(net_lost)?;
                sequence
                    .step(&pdu, self.framed.last_read_at(), &mut buf)
                    .map_err(session_error)?
            } else {
                sequence.step_no_input(&mut buf).map_err(session_error)?
            };
            if written.size().is_some() {
                self.framed.write_all(buf.filled()).map_err(net_lost)?;
            }
            if let ConnectionActivationState::Finalized {
                desktop_size,
                share_id,
                enable_server_pointer,
                pointer_software_rendering,
                static_channel_chunk_size,
                ..
            } = sequence.connection_activation_state()
            {
                if !self.stage.reactivate(
                    sequence.io_channel_id(),
                    sequence.user_channel_id(),
                    share_id,
                    enable_server_pointer,
                    pointer_software_rendering,
                    static_channel_chunk_size,
                ) {
                    return Err(session_error("invalid channel settings after reactivation"));
                }
                self.image =
                    DecodedImage::new(PixelFormat::RgbA32, desktop_size.width, desktop_size.height);
                self.size = (desktop_size.width, desktop_size.height);
                out.send(&Message::Size {
                    width: desktop_size.width,
                    height: desktop_size.height,
                })
                .map_err(output_closed)?;
                self.full_dirty();
                self.resize_pending = None;
                return Ok(());
            }
        }
    }

    fn send_input(
        &mut self,
        events: &[FastPathInputEvent],
        out: &Output,
    ) -> Result<(), SessionError> {
        if events.is_empty() {
            return Ok(());
        }
        let outputs = self
            .stage
            .process_fastpath_input(&mut self.image, events)
            .map_err(session_error)?;
        self.handle_outputs(outputs, out).map(|_| ())
    }

    fn key(
        &mut self,
        down: bool,
        keysym: u32,
        code: &str,
        out: &Output,
    ) -> Result<(), SessionError> {
        let release = if down {
            KeyboardFlags::empty()
        } else {
            KeyboardFlags::RELEASE
        };
        let events: Vec<_> = keys::translate(code, keysym)
            .into_iter()
            .map(|key| match key {
                RdpKey::Scancode { code, extended } => {
                    let flags = if extended {
                        release | KeyboardFlags::EXTENDED
                    } else {
                        release
                    };
                    FastPathInputEvent::KeyboardEvent(flags, code)
                }
                RdpKey::Unicode(unit) => FastPathInputEvent::UnicodeKeyboardEvent(release, unit),
            })
            .collect();
        self.send_input(&events, out)
    }

    fn mouse(
        &mut self,
        x: u16,
        y: u16,
        buttons: u8,
        wheel_y: i8,
        wheel_x: i8,
        out: &Output,
    ) -> Result<(), SessionError> {
        let x = x.min(self.size.0.saturating_sub(1));
        let y = y.min(self.size.1.saturating_sub(1));
        let mut events = Vec::new();
        let changed = buttons ^ self.buttons;
        if changed == 0 && wheel_y == 0 && wheel_x == 0 {
            events.push(FastPathInputEvent::MouseEvent(MousePdu {
                flags: PointerFlags::MOVE,
                number_of_wheel_rotation_units: 0,
                x_position: x,
                y_position: y,
            }));
        }
        for (bit, flags) in [
            (1u8, PointerFlags::LEFT_BUTTON),
            (2, PointerFlags::MIDDLE_BUTTON_OR_WHEEL),
            (4, PointerFlags::RIGHT_BUTTON),
        ] {
            if changed & bit != 0 {
                let down = if buttons & bit != 0 {
                    PointerFlags::DOWN
                } else {
                    PointerFlags::empty()
                };
                events.push(FastPathInputEvent::MouseEvent(MousePdu {
                    flags: flags | down,
                    number_of_wheel_rotation_units: 0,
                    x_position: x,
                    y_position: y,
                }));
            }
        }
        for (bit, flags) in [(8u8, PointerXFlags::BUTTON1), (16, PointerXFlags::BUTTON2)] {
            if changed & bit != 0 {
                let down = if buttons & bit != 0 {
                    PointerXFlags::DOWN
                } else {
                    PointerXFlags::empty()
                };
                events.push(FastPathInputEvent::MouseEventEx(MouseXPdu {
                    flags: flags | down,
                    x_position: x,
                    y_position: y,
                }));
            }
        }
        self.buttons = buttons;
        // One wheel notch is 120 units; browser "down" (positive) is RDP negative.
        for _ in 0..wheel_y.unsigned_abs().min(10) {
            events.push(FastPathInputEvent::MouseEvent(MousePdu {
                flags: PointerFlags::VERTICAL_WHEEL,
                number_of_wheel_rotation_units: if wheel_y > 0 { -120 } else { 120 },
                x_position: x,
                y_position: y,
            }));
        }
        for _ in 0..wheel_x.unsigned_abs().min(10) {
            events.push(FastPathInputEvent::MouseEvent(MousePdu {
                flags: PointerFlags::HORIZONTAL_WHEEL,
                number_of_wheel_rotation_units: if wheel_x > 0 { 120 } else { -120 },
                x_position: x,
                y_position: y,
            }));
        }
        self.send_input(&events, out)
    }

    fn resize(&mut self, width: u16, height: u16, dpi: u16) -> Result<(), SessionError> {
        if !self.opts.resize || self.resize_off {
            return Ok(());
        }
        let (w, h) = fit_size(width, height);
        if (w, h) == self.size && self.resize_pending.is_none() {
            return Ok(());
        }
        // None: the server has no Display Control channel (yet); the browser scales instead.
        if let Some(frame) =
            self.stage
                .encode_resize(u32::from(w), u32::from(h), Some(scale_for(dpi)), None)
        {
            let frame = frame.map_err(session_error)?;
            self.write(&frame)?;
            // Keep the first request's time and size (the one to go back to); aim for the latest.
            let from = self.size;
            let pending = self.resize_pending.get_or_insert(PendingResize {
                asked: Instant::now(),
                from,
                to: (w, h),
            });
            pending.to = (w, h);
            // Room for a server that starts drawing at the new size without telling us (xrdp 0.9):
            // those updates land in the image instead of being clipped away.
            let (iw, ih) = (self.image.width(), self.image.height());
            if w > iw || h > ih {
                self.image = DecodedImage::new(PixelFormat::RgbA32, w.max(iw), h.max(ih));
            }
        }
        Ok(())
    }

    /// Some servers (xrdp 0.9) apply a Display Control resize without the Deactivation-Reactivation
    /// sequence and simply start drawing at the new size. An update reaching past the current
    /// picture while a resize is pending means exactly that: take the new size and ask for a full
    /// repaint. Returns true when it did.
    fn silent_resize(
        &mut self,
        rect: &InclusiveRectangle,
        out: &Output,
    ) -> Result<bool, SessionError> {
        let Some(pending) = self.resize_pending else {
            return Ok(false);
        };
        let (w, h) = pending.to;
        let beyond = rect.right >= self.size.0 || rect.bottom >= self.size.1;
        if !beyond || rect.right >= w || rect.bottom >= h {
            return Ok(false);
        }
        self.resize_pending = None;
        self.size = (w, h);
        out.send(&Message::Size {
            width: w,
            height: h,
        })
        .map_err(output_closed)?;
        // The update that showed the new size is already in the image (it was made big enough).
        self.full_dirty();
        for frame in self
            .stage
            .request_full_redraw(w, h, true, true)
            .map_err(session_error)?
        {
            self.write(&frame)?;
        }
        Ok(true)
    }

    /// A resize the server never confirmed: ask for the old size back (the desktop then matches
    /// the picture again) and stop resizing for this session.
    fn check_resize(&mut self, out: &Output) -> Result<(), SessionError> {
        let Some(PendingResize {
            asked,
            from: (w, h),
            ..
        }) = self.resize_pending
        else {
            return Ok(());
        };
        if asked.elapsed() < RESIZE_CONFIRM {
            return Ok(());
        }
        self.resize_pending = None;
        self.resize_off = true;
        out.log(
            "warn",
            "The RDP server did not confirm a resize; live resize is off for this session and \
             the picture is scaled instead.",
        );
        if let Some(frame) = self
            .stage
            .encode_resize(u32::from(w), u32::from(h), None, None)
        {
            let frame = frame.map_err(session_error)?;
            self.write(&frame)?;
        }
        Ok(())
    }

    fn cliprdr_send(
        &mut self,
        f: impl FnOnce(
            &mut CliprdrClient,
        ) -> ironrdp_pdu::PduResult<
            ironrdp_cliprdr::CliprdrSvcMessages<ironrdp_cliprdr::Client>,
        >,
    ) -> Result<(), SessionError> {
        let Some(cliprdr) = self.stage.get_svc_processor_mut::<CliprdrClient>() else {
            return Ok(());
        };
        let messages = f(cliprdr).map_err(session_error)?;
        let bytes = self
            .stage
            .process_svc_processor_messages(messages)
            .map_err(session_error)?;
        self.write(&bytes)
    }

    /// Filesystem replies the drive backend finished outside a request (e.g. after a lock).
    fn drive_replies(&mut self) -> Result<(), SessionError> {
        if !self.drive {
            return Ok(());
        }
        let Some(rdpdr) = self.stage.get_svc_processor_mut::<Rdpdr>() else {
            return Ok(());
        };
        let messages = rdpdr.poll_deferred_messages().map_err(session_error)?;
        if messages.is_empty() {
            return Ok(());
        }
        let bytes = self
            .stage
            .process_svc_processor_messages(SvcProcessorMessages::<Rdpdr>::new(messages))
            .map_err(session_error)?;
        self.write(&bytes)
    }

    fn announce_local(&mut self) -> Result<(), SessionError> {
        let formats: Vec<ClipboardFormat> = match &self.local {
            Some(LocalClip::Text(_)) => {
                vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]
            }
            Some(LocalClip::Image(_)) => vec![ClipboardFormat::new(ClipboardFormatId::CF_DIB)],
            None => Vec::new(),
        };
        self.cliprdr_send(|c| c.initiate_copy(&formats))
    }

    fn clipboard_events(&mut self, out: &Output) -> Result<(), SessionError> {
        let Some(queue) = self.clip.clone() else {
            return Ok(());
        };
        loop {
            let event = match queue.lock() {
                Ok(mut q) => q.pop_front(),
                Err(_) => None,
            };
            let Some(event) = event else { return Ok(()) };
            match event {
                ClipEvent::AnnounceLocal => self.announce_local()?,
                ClipEvent::RemoteCopy(formats) => {
                    if let Some(format) = clipboard::pick_format(&formats) {
                        if let Some(c) = self.stage.get_svc_processor_mut::<CliprdrClient>() {
                            if let Some(b) = c.downcast_backend_mut::<QueueBackend>() {
                                b.requested = Some(format);
                            }
                        }
                        self.cliprdr_send(|c| c.initiate_paste(format))?;
                    }
                }
                ClipEvent::DataRequest(format) => {
                    let response = match (&self.local, format) {
                        (Some(LocalClip::Text(text)), ClipboardFormatId::CF_UNICODETEXT) => {
                            FormatDataResponse::new_unicode_string(
                                &clipboard::windows_line_endings(text),
                            )
                        }
                        (Some(LocalClip::Image(dib)), ClipboardFormatId::CF_DIB) => {
                            FormatDataResponse::new_data(dib.clone())
                        }
                        (Some(LocalClip::Text(text)), ClipboardFormatId::CF_TEXT) => {
                            let latin: String = clipboard::windows_line_endings(text)
                                .chars()
                                .map(|c| if u32::from(c) < 256 { c } else { '?' })
                                .collect();
                            let bytes: Vec<u8> = latin
                                .chars()
                                .map(|c| u32::from(c) as u8)
                                .chain(std::iter::once(0))
                                .collect();
                            FormatDataResponse::new_data(bytes)
                        }
                        _ => FormatDataResponse::new_error(),
                    };
                    self.cliprdr_send(move |c| c.submit_format_data(response))?;
                }
                ClipEvent::RemoteText(Some(text)) if !self.opts.read_only => {
                    // The server's filter decides whether it reaches the browser.
                    out.send(&Message::Clipboard {
                        kind: CLIPBOARD_TEXT,
                        data: text.into_bytes(),
                    })
                    .map_err(output_closed)?;
                }
                ClipEvent::RemoteText(_) => {}
                ClipEvent::RemoteImage(Some(png)) if !self.opts.read_only => {
                    out.send(&Message::Clipboard {
                        kind: CLIPBOARD_PNG,
                        data: png,
                    })
                    .map_err(output_closed)?;
                }
                ClipEvent::RemoteImage(_) => {}
            }
        }
    }
}

/// `rect` limited to a desktop of `size` (an empty rectangle past it is dropped later).
fn clip(rect: &InclusiveRectangle, (w, h): (u16, u16)) -> InclusiveRectangle {
    InclusiveRectangle {
        left: rect.left,
        top: rect.top,
        right: rect.right.min(w.saturating_sub(1)),
        bottom: rect.bottom.min(h.saturating_sub(1)),
    }
}

fn union(a: &InclusiveRectangle, b: &InclusiveRectangle) -> InclusiveRectangle {
    InclusiveRectangle {
        left: a.left.min(b.left),
        top: a.top.min(b.top),
        right: a.right.max(b.right),
        bottom: a.bottom.max(b.bottom),
    }
}

/// RECT_RAW messages (opaque RGBA) for one changed area, split into bands so no message is
/// larger than [`MAX_RECT_BYTES`].
fn rect_messages(image: &DecodedImage, rect: &InclusiveRectangle) -> Vec<Message> {
    let (iw, ih) = (image.width(), image.height());
    if iw == 0 || ih == 0 || rect.left >= iw || rect.top >= ih {
        return Vec::new();
    }
    let right = rect.right.min(iw - 1);
    let bottom = rect.bottom.min(ih - 1);
    if right < rect.left || bottom < rect.top {
        return Vec::new();
    }
    let w = usize::from(right - rect.left + 1);
    let h = usize::from(bottom - rect.top + 1);
    let bpp = image.bytes_per_pixel();
    let stride = image.stride();
    let data = image.data();
    let rows_per_band = (MAX_RECT_BYTES / (w * 4)).max(1);
    let mut messages = Vec::new();
    let mut row = 0;
    while row < h {
        let rows = rows_per_band.min(h - row);
        let mut rgba = Vec::with_capacity(w * rows * 4);
        for r in 0..rows {
            let y = usize::from(rect.top) + row + r;
            let start = y * stride + usize::from(rect.left) * bpp;
            for px in data[start..start + w * bpp].chunks_exact(bpp) {
                rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
        messages.push(Message::RectRaw {
            x: rect.left,
            y: rect.top + row as u16,
            width: w as u16,
            height: rows as u16,
            rgba,
        });
        row += rows;
    }
    messages
}

impl RdpBackend for IronRdp {
    fn name(&self) -> &'static str {
        "ironrdp"
    }

    fn connect(&mut self, config: &StartConfig, out: &Output) -> Result<(), SessionError> {
        let opts = RdpOptions::parse(config)?;
        self.session = Some(connect(config, opts, out)?);
        Ok(())
    }

    fn input(&mut self, message: &Message, out: &Output) -> Result<(), SessionError> {
        let Some(s) = self.session.as_mut() else {
            return Ok(());
        };
        match message {
            Message::FrameAck { frame } => {
                s.acked = *frame;
                s.flush_frame(out)
            }
            Message::Resize { width, height, dpi } => s.resize(*width, *height, *dpi),
            _ if s.opts.read_only => Ok(()),
            Message::Key { down, keysym, code } => s.key(*down, *keysym, code, out),
            Message::Mouse {
                x,
                y,
                buttons,
                wheel_y,
                wheel_x,
            } => s.mouse(*x, *y, *buttons, *wheel_y, *wheel_x, out),
            Message::Clipboard {
                kind: CLIPBOARD_TEXT,
                data,
            } if s.clip.is_some() => {
                let mut text = String::from_utf8_lossy(data).into_owned();
                if text.len() > clipboard::MAX_TEXT {
                    let mut cut = clipboard::MAX_TEXT;
                    while !text.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    text.truncate(cut);
                }
                s.local = Some(LocalClip::Text(text));
                s.announce_local()
            }
            Message::Clipboard {
                kind: CLIPBOARD_PNG,
                data,
            } if s.clip.is_some() => {
                // Unreadable or oversized images are ignored (the browser checks the size first).
                let Some(dib) = crate::image::decode_png(data)
                    .and_then(|(w, h, rgba)| crate::image::rgba_to_dib(w, h, &rgba))
                else {
                    return Ok(());
                };
                s.local = Some(LocalClip::Image(dib));
                s.announce_local()
            }
            _ => Ok(()),
        }
    }

    fn poll(&mut self, out: &Output, budget: usize) -> Result<bool, SessionError> {
        let Some(s) = self.session.as_mut() else {
            return Ok(false);
        };
        let mut handled = 0;
        while handled < budget {
            match s.framed.read_pdu() {
                Ok((action, frame)) => {
                    let outputs = s
                        .stage
                        .process(&mut s.image, action, &frame, s.framed.last_read_at())
                        .map_err(session_error)?;
                    if !s.handle_outputs(outputs, out)? {
                        return Ok(false);
                    }
                    handled += 1;
                }
                Err(e) if is_timeout(&e) => break,
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                    s.ended = Some("The computer closed the connection.".into());
                    return Ok(false);
                }
                Err(e) => return Err(net_lost(e)),
            }
        }
        s.clipboard_events(out)?;
        s.drive_replies()?;
        s.check_resize(out)?;
        s.flush_frame(out)?;
        Ok(true)
    }

    fn end_message(&self) -> Option<String> {
        self.session.as_ref().and_then(|s| s.ended.clone())
    }

    fn disconnect(&mut self) {
        if let Some(s) = self.session.as_mut() {
            if let Ok(outputs) = s.stage.graceful_shutdown() {
                for output in outputs {
                    if let ActiveStageOutput::ResponseFrame(frame) = output {
                        let _ = s.framed.write_all(&frame);
                    }
                }
            }
            // Say goodbye at the TLS level too, so the server sees a clean close.
            let tls = &mut s.framed.get_inner_mut().0 .0;
            tls.conn.send_close_notify();
            let _ = tls.flush();
            let _ = tls.sock.shutdown(std::net::Shutdown::Both);
        }
        self.session = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start(options: &str) -> StartConfig {
        StartConfig::parse(&format!(
            r#"{{"v":1,"protocol":"rdp","host":"h","port":3389,"username":"u","options":{options}}}"#
        ))
        .unwrap()
    }

    #[test]
    fn parses_options() {
        let o = RdpOptions::parse(&start("{}")).unwrap();
        assert_eq!(o.security, Security::Any);
        assert!(!o.ignore_cert && o.clipboard && o.resize && !o.read_only);
        assert_eq!(o.color_depth, 32);
        assert!(o.performance.contains(PerformanceFlags::DISABLE_WALLPAPER));
        // Off unless asked for, like the Classic engine.
        assert!(o.performance.contains(PerformanceFlags::DISABLE_THEMING));
        assert!(!o
            .performance
            .contains(PerformanceFlags::ENABLE_FONT_SMOOTHING));
        let o = RdpOptions::parse(&start(
            r#"{"security":"nla","ignoreCert":true,"colorDepth":16,"clipboard":false,"resize":false,"enableWallpaper":true,"domain":"CORP"}"#,
        ))
        .unwrap();
        assert_eq!(o.security, Security::Nla);
        assert!(o.ignore_cert && !o.clipboard && !o.resize);
        assert_eq!(o.color_depth, 16);
        assert_eq!(o.domain.as_deref(), Some("CORP"));
        assert!(!o.performance.contains(PerformanceFlags::DISABLE_WALLPAPER));
        let err = RdpOptions::parse(&start(r#"{"security":"rdp"}"#)).unwrap_err();
        assert_eq!(err.code, "security_unsupported");
    }

    #[test]
    fn splits_domain_user() {
        assert_eq!(
            split_user("CORP\\bob", None),
            ("bob".into(), Some("CORP".into()))
        );
        assert_eq!(
            split_user("CORP\\bob", Some("OTHER")),
            ("CORP\\bob".into(), Some("OTHER".into()))
        );
        assert_eq!(
            split_user("bob@corp.local", None),
            ("bob@corp.local".into(), None)
        );
        assert_eq!(split_user("bob", Some(" ")), ("bob".into(), None));
        assert_eq!(split_user("\\bob", None), ("\\bob".into(), None));
    }

    #[test]
    fn fits_sizes() {
        assert_eq!(fit_size(1001, 700), (1000, 700));
        assert_eq!(fit_size(10, 10), (200, 200));
        assert_eq!(fit_size(9000, 9000), (8192, 8192));
        assert_eq!(scale_for(96), 100);
        assert_eq!(scale_for(192), 200);
    }

    #[test]
    fn rect_messages_are_opaque_rgba_and_banded() {
        let mut image = DecodedImage::new(PixelFormat::RgbA32, 1200, 1000);
        let r = InclusiveRectangle {
            left: 0,
            top: 0,
            right: 1199,
            bottom: 999,
        };
        let messages = rect_messages(&image, &r);
        assert!(messages.len() > 1);
        let mut rows = 0;
        for m in &messages {
            match m {
                Message::RectRaw {
                    width,
                    height,
                    rgba,
                    ..
                } => {
                    assert_eq!(*width, 1200);
                    assert!(rgba.len() <= MAX_RECT_BYTES);
                    assert_eq!(rgba[3], 255);
                    rows += usize::from(*height);
                }
                other => panic!("{other:?}"),
            }
        }
        assert_eq!(rows, 1000);
        // Off-image and clipped areas.
        let _ = &mut image;
        let off = InclusiveRectangle {
            left: 1300,
            top: 0,
            right: 1400,
            bottom: 10,
        };
        assert!(rect_messages(&image, &off).is_empty());
        let clip = InclusiveRectangle {
            left: 1190,
            top: 990,
            right: 1400,
            bottom: 1400,
        };
        match &rect_messages(&image, &clip)[0] {
            Message::RectRaw { width, height, .. } => assert_eq!((*width, *height), (10, 10)),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn parses_console_option() {
        assert!(!RdpOptions::parse(&start("{}")).unwrap().console);
        assert!(
            RdpOptions::parse(&start(r#"{"console":true}"#))
                .unwrap()
                .console
        );
        assert!(
            !RdpOptions::parse(&start(r#"{"console":false}"#))
                .unwrap()
                .console
        );
    }

    /// The 12-byte Client Cluster Data block (header type CS_CLUSTER 0xC004, length 12, flags,
    /// RedirectedSessionID), little-endian as in [MS-RDPBCGR] 2.2.1.3.5.
    const CONSOLE_CLUSTER_BLOCK: [u8; 12] = [
        0x04, 0xC0, 0x0C, 0x00, // header: CS_CLUSTER, 12 bytes
        0x0F, 0x00, 0x00, 0x00, // REDIRECTION_SUPPORTED | SESSIONID_FIELD_VALID | version 4
        0x00, 0x00, 0x00, 0x00, // RedirectedSessionID 0 = console
    ];

    #[test]
    fn console_cluster_data_encodes_like_mstsc_admin() {
        let bytes = ironrdp_core::encode_vec(&console_cluster_data()).unwrap();
        assert_eq!(bytes, CONSOLE_CLUSTER_BLOCK[4..]);
    }

    /// Runs the connector up to its MCS Connect Initial (the GCC settings blocks) with a fake
    /// server that picks TLS, and returns the bytes it would send.
    fn connect_initial_bytes(options: &str) -> Vec<u8> {
        use ironrdp_pdu::nego::{ConnectionConfirm, ResponseFlags, SecurityProtocol};
        use ironrdp_pdu::x224::X224;
        let mut start = start(options);
        start.password = Some("p".into());
        let opts = RdpOptions::parse(&start).unwrap();
        let addr = "127.0.0.1:50000".parse().unwrap();
        let mut connector =
            ClientConnector::new(connector_config(&start, &opts, (1024, 768)), addr);
        if opts.console {
            connector = connector.with_cluster_data(console_cluster_data());
        }
        let mut buf = WriteBuf::new();
        connector.step_no_input(&mut buf).unwrap(); // X.224 Connection Request
        let confirm = ironrdp_core::encode_vec(&X224(ConnectionConfirm::Response {
            flags: ResponseFlags::empty(),
            protocol: SecurityProtocol::SSL,
        }))
        .unwrap();
        buf.clear();
        connector.step(&confirm, None, &mut buf).unwrap();
        assert!(connector.should_perform_security_upgrade());
        connector.mark_security_upgrade_as_done();
        buf.clear();
        connector.step_no_input(&mut buf).unwrap(); // MCS Connect Initial
        buf.filled().to_vec()
    }

    fn contains(haystack: &[u8], needle: &[u8]) -> bool {
        haystack.windows(needle.len()).any(|w| w == needle)
    }

    #[test]
    fn console_option_puts_the_cluster_block_on_the_wire() {
        let with = connect_initial_bytes(r#"{"console":true}"#);
        assert!(contains(&with, &CONSOLE_CLUSTER_BLOCK), "{with:02x?}");
        let without = connect_initial_bytes("{}");
        // No CS_CLUSTER block at all without the option (unchanged from E3/E4).
        assert!(
            !contains(&without, &[0x04, 0xC0, 0x0C, 0x00]),
            "{without:02x?}"
        );
        assert_eq!(with.len(), without.len() + 12);
    }

    #[test]
    fn connection_refused_is_a_clear_error() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let config = StartConfig::parse(&format!(
            r#"{{"v":1,"protocol":"rdp","host":"127.0.0.1","port":{port},"username":"u","password":"p"}}"#
        ))
        .unwrap();
        let out = Output::new(Box::new(io::sink()));
        let err = IronRdp::new().connect(&config, &out).err().unwrap();
        assert_eq!(err.code, "connect_failed");
    }
}
