//! TLS for RDP (the "enhanced security" every current Windows uses, with or without NLA).
//!
//! Matches what the Classic engine does with the connection's "Ignore the server certificate"
//! option:
//! - ticked: the connection is encrypted but the certificate is not checked against a CA (most
//!   Windows PCs use the self-signed certificate Remote Desktop generates). The server must still
//!   prove it holds the certificate's key, and with NLA the CredSSP exchange is bound to this
//!   certificate's public key.
//! - not ticked: the certificate must chain to a trusted CA (the system's root store) and match
//!   the host name or IP address of the connection.

use crate::vnc::tls::AcceptSelfSigned;
use rustls::client::WebPkiServerVerifier;
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore};
use std::sync::Arc;

/// Why no TLS client could be made.
#[derive(Debug)]
pub enum TlsSetupError {
    /// No trusted root certificates were found on this system.
    NoRoots,
    Other(String),
}

/// A TLS client for `host`. `verify` checks the certificate against the system's CAs.
// The ring provider is deprecated only because it lacks post-quantum key exchange; the
// alternative (aws-lc-rs) needs CMake and a C toolchain in the Alpine build.
#[allow(deprecated)]
pub fn client(host: &str, verify: bool) -> Result<ClientConnection, TlsSetupError> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .map_err(|e| TlsSetupError::Other(e.to_string()))?;
    let mut config = if verify {
        let mut roots = RootCertStore::empty();
        let found = rustls_native_certs::load_native_certs();
        for cert in found.certs {
            let _ = roots.add(cert);
        }
        if roots.is_empty() {
            return Err(TlsSetupError::NoRoots);
        }
        let verifier = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
            .build()
            .map_err(|e| TlsSetupError::Other(e.to_string()))?;
        builder.with_webpki_verifier(verifier).with_no_client_auth()
    } else {
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptSelfSigned(provider)))
            .with_no_client_auth()
    };
    // CredSSP binds to this exact TLS connection; Windows does not resume RDP TLS sessions.
    config.resumption = rustls::client::Resumption::disabled();
    let name = ServerName::try_from(host.to_owned())
        .or_else(|_| ServerName::try_from("rdp.invalid".to_owned()))
        .map_err(|e| TlsSetupError::Other(e.to_string()))?;
    ClientConnection::new(Arc::new(config), name).map_err(|e| TlsSetupError::Other(e.to_string()))
}

/// The SubjectPublicKeyInfo's key bytes of a DER certificate (what CredSSP binds to).
pub fn public_key(cert_der: &[u8]) -> Option<Vec<u8>> {
    use x509_cert::der::Decode;
    let cert = x509_cert::Certificate::from_der(cert_der).ok()?;
    cert.tbs_certificate()
        .subject_public_key_info()
        .subject_public_key
        .as_bytes()
        .map(<[u8]>::to_vec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_both_kinds_of_client() {
        assert!(client("192.168.77.10", false).is_ok());
        assert!(client("pc.example", false).is_ok());
        // Strict mode needs a root store; CI images and the app image ship one.
        match client("pc.example", true) {
            Ok(_) | Err(TlsSetupError::NoRoots) => {}
            Err(TlsSetupError::Other(e)) => panic!("{e}"),
        }
    }

    #[test]
    fn rejects_garbage_certificates() {
        assert_eq!(public_key(b"not a certificate"), None);
    }
}
