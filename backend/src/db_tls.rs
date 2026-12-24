//! How the API reaches PostgreSQL: the address, and whether TLS protects it.
//! Follows libpq's `sslmode` and `sslrootcert`, so one address means the same
//! to the API and to `psql`. `scripts/database-connection.mjs` holds the same
//! rules for the migration and start scripts.
use std::fmt;
use std::future::Future;
use std::io;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use deadpool_postgres::Connect;
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme,
};
use sha2::{Digest, Sha256, Sha384, Sha512};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::task::JoinHandle;
use tokio_postgres::config::{Host, SslMode};
use tokio_postgres::tls::{ChannelBinding, MakeTlsConnect, TlsConnect, TlsStream};
use tokio_postgres::{Client, Config, Connection, Socket};

pub type DatabaseConnection = Connection<Socket, DatabaseTlsStream>;

/// A parsed `DATABASE_URL`.
pub struct DatabaseAddress {
    pub config: Config,
    pub tls: DatabaseTls,
}

impl DatabaseAddress {
    pub fn parse(database_url: &str) -> Result<Self, AddressError> {
        let (address, options) = split_tls_options(database_url)?;
        let mut config = address
            .parse::<Config>()
            .map_err(|error| AddressError(format!("the database address is not valid: {error}")))?;
        // TLS needs a name to ask for, which an address given as a number has too.
        if config.get_hosts().is_empty() {
            for address in config.get_hostaddrs().to_vec() {
                config.host(address.to_string());
            }
        }
        let mode = options.mode.unwrap_or(match config.get_ssl_mode() {
            SslMode::Disable => TlsMode::Disable,
            SslMode::Require => TlsMode::Require,
            _ => TlsMode::Prefer,
        });
        let mode = match public_host(&config) {
            Some(host) if mode == TlsMode::Disable => {
                return Err(AddressError(format!(
                    "{host} is a public address, so the database connection must be encrypted; remove sslmode=disable"
                )));
            }
            Some(_) => mode.max(TlsMode::Require),
            None => mode,
        };
        config.ssl_mode(match mode {
            TlsMode::Disable => SslMode::Disable,
            TlsMode::Prefer => SslMode::Prefer,
            TlsMode::Require | TlsMode::VerifyCa | TlsMode::VerifyFull => SslMode::Require,
        });
        Ok(Self {
            config,
            tls: DatabaseTls::new(mode, options.root_certificate.as_deref())?,
        })
    }

    pub async fn connect(&self) -> Result<(Client, DatabaseConnection), tokio_postgres::Error> {
        self.tls.open(&self.config).await
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct AddressError(String);

impl fmt::Display for AddressError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for AddressError {}

/// Ordered from the weakest promise to the strongest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum TlsMode {
    Disable,
    /// TLS if the server offers it, without checking its certificate.
    Prefer,
    Require,
    /// The certificate must come from a trusted authority.
    VerifyCa,
    /// It must also name the host.
    VerifyFull,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct TlsOptions {
    mode: Option<TlsMode>,
    root_certificate: Option<String>,
}

/// Takes out of a URL what tokio-postgres does not know. An address written as
/// `key=value` pairs is left to it.
fn split_tls_options(database_url: &str) -> Result<(String, TlsOptions), AddressError> {
    let mut options = TlsOptions::default();
    let is_url = ["postgres://", "postgresql://"]
        .iter()
        .any(|scheme| database_url.starts_with(scheme));
    // A password may contain a question mark, the host after it may not.
    let query_start = database_url
        .find('@')
        .map_or(Some(0), Some)
        .and_then(|from| database_url[from..].find('?').map(|at| from + at));
    let Some(query_start) = query_start.filter(|_| is_url) else {
        return Ok((database_url.to_owned(), options));
    };
    let mut kept = Vec::new();
    for parameter in database_url[query_start + 1..].split('&') {
        match parameter.split_once('=') {
            Some(("sslmode", value)) => {
                options.mode = Some(match value {
                    "disable" => TlsMode::Disable,
                    "allow" | "prefer" => TlsMode::Prefer,
                    "require" => TlsMode::Require,
                    "verify-ca" => TlsMode::VerifyCa,
                    "verify-full" => TlsMode::VerifyFull,
                    _ => return Err(AddressError(format!("unknown sslmode {value}"))),
                });
            }
            Some(("sslrootcert", value)) if !value.is_empty() => {
                options.root_certificate = Some(percent_decode(value));
            }
            _ => kept.push(parameter),
        }
    }
    match (options.root_certificate.as_deref(), options.mode) {
        (Some("system"), None) => options.mode = Some(TlsMode::VerifyFull),
        (Some("system"), Some(mode)) if mode < TlsMode::VerifyFull => {
            return Err(AddressError(
                "sslrootcert=system needs sslmode=verify-full".to_owned(),
            ));
        }
        // A given authority is there to be checked.
        (Some(_), Some(TlsMode::Require)) => options.mode = Some(TlsMode::VerifyCa),
        _ => {}
    }
    let mut address = database_url[..query_start].to_owned();
    if !kept.is_empty() {
        address.push('?');
        address.push_str(&kept.join("&"));
    }
    Ok((address, options))
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let escaped = (bytes[index] == b'%')
            .then(|| value.get(index + 1..index + 3))
            .flatten()
            .and_then(|digits| u8::from_str_radix(digits, 16).ok());
        decoded.push(escaped.unwrap_or(bytes[index]));
        index += if escaped.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// The first host that is not on this machine or in a private network.
fn public_host(config: &Config) -> Option<String> {
    let addresses = config.get_hostaddrs();
    if !addresses.is_empty() {
        return addresses
            .iter()
            .find(|address| !is_private_address(**address))
            .map(ToString::to_string);
    }
    config.get_hosts().iter().find_map(|host| match host {
        Host::Tcp(name) if !is_private_name(name) => Some(name.clone()),
        _ => None,
    })
}

fn is_private_name(name: &str) -> bool {
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    if let Ok(address) = name.parse::<IpAddr>() {
        return is_private_address(address);
    }
    !name.contains('.')
        || [".internal", ".local", ".localhost"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

fn is_private_address(address: IpAddr) -> bool {
    match address.to_canonical() {
        IpAddr::V4(address) => {
            let [first, second, ..] = address.octets();
            address.is_loopback()
                || address.is_private()
                || address.is_link_local()
                // Shared address space, which hosting providers use inside.
                || (first == 100 && (64..128).contains(&second))
        }
        IpAddr::V6(address) => {
            address.is_loopback() || address.is_unique_local() || address.is_unicast_link_local()
        }
    }
}

/// Opens connections with the protection the address asks for.
#[derive(Clone, Debug)]
pub struct DatabaseTls {
    client: Arc<ClientConfig>,
    /// `prefer` promises nothing, so a server whose TLS does not work is still
    /// reached without it, as before.
    plain_after_failure: bool,
}

impl DatabaseTls {
    fn new(mode: TlsMode, root_certificate: Option<&str>) -> Result<Self, AddressError> {
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let verifier = if mode >= TlsMode::VerifyCa {
            CertificateCheck::trusting(&provider, root_certificate, mode == TlsMode::VerifyFull)?
        } else {
            CertificateCheck {
                provider: Arc::clone(&provider),
                authorities: None,
            }
        };
        let mut client = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|error| AddressError(format!("TLS is not available: {error}")))?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth();
        client.alpn_protocols = vec![b"postgresql".to_vec()];
        Ok(Self {
            client: Arc::new(client),
            plain_after_failure: mode == TlsMode::Prefer,
        })
    }

    async fn open(
        &self,
        config: &Config,
    ) -> Result<(Client, DatabaseConnection), tokio_postgres::Error> {
        let result = config.connect(self.clone()).await;
        let handshake_failed = result.as_ref().err().is_some_and(|error| {
            std::error::Error::source(error).is_some_and(|source| source.is::<HandshakeError>())
        });
        if !handshake_failed || !self.plain_after_failure {
            return result;
        }
        if let Err(error) = &result {
            tracing::warn!(%error, "database TLS failed; connecting without it");
        }
        let mut config = config.clone();
        config.ssl_mode(SslMode::Disable);
        config.connect(self.clone()).await
    }
}

impl Connect for DatabaseTls {
    fn connect(
        &self,
        config: &Config,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<(Client, JoinHandle<()>), tokio_postgres::Error>>
                + Send
                + '_,
        >,
    > {
        let config = config.clone();
        Box::pin(async move {
            let (client, connection) = self.open(&config).await?;
            let connection = tokio::spawn(async move {
                if let Err(error) = connection.await {
                    tracing::warn!(%error, "database connection failed");
                }
            });
            Ok((client, connection))
        })
    }
}

impl MakeTlsConnect<Socket> for DatabaseTls {
    type Stream = DatabaseTlsStream;
    type TlsConnect = Handshake;
    type Error = HandshakeError;

    fn make_tls_connect(&mut self, host: &str) -> Result<Handshake, HandshakeError> {
        let name = ServerName::try_from(host.to_owned()).or_else(|error| {
            // A container name may hold characters no certificate can. That
            // matters only where the certificate has to name the host, and
            // there an address that no certificate names is refused.
            if host.is_empty() {
                Err(HandshakeError(io::Error::other(error)))
            } else {
                Ok(ServerName::from(IpAddr::from([0, 0, 0, 0])))
            }
        })?;
        Ok(Handshake {
            client: Arc::clone(&self.client),
            name,
        })
    }
}

pub struct Handshake {
    client: Arc<ClientConfig>,
    name: ServerName<'static>,
}

impl TlsConnect<Socket> for Handshake {
    type Stream = DatabaseTlsStream;
    type Error = HandshakeError;
    type Future = Pin<Box<dyn Future<Output = Result<DatabaseTlsStream, HandshakeError>> + Send>>;

    fn connect(self, socket: Socket) -> Self::Future {
        Box::pin(async move {
            tokio_rustls::TlsConnector::from(self.client)
                .connect(self.name, socket)
                .await
                .map(|stream| DatabaseTlsStream(Box::new(stream)))
                .map_err(HandshakeError)
        })
    }
}

/// Tells a failed handshake apart from every other reason not to connect.
#[derive(Debug)]
pub struct HandshakeError(io::Error);

impl fmt::Display for HandshakeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

impl std::error::Error for HandshakeError {}

pub struct DatabaseTlsStream(Box<tokio_rustls::client::TlsStream<Socket>>);

impl AsyncRead for DatabaseTlsStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(context, buffer)
    }
}

impl AsyncWrite for DatabaseTlsStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(context, bytes)
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(context)
    }
}

impl TlsStream for DatabaseTlsStream {
    /// Ties the password exchange to the server's certificate, so it fails if
    /// something in between presents another one, also where the certificate
    /// itself is not checked.
    fn channel_binding(&self) -> ChannelBinding {
        let (_, session) = self.0.get_ref();
        session
            .peer_certificates()
            .and_then(|certificates| certificate_digest(certificates.first()?))
            .map_or_else(ChannelBinding::none, ChannelBinding::tls_server_end_point)
    }
}

/// The certificate's hash under its own signature's hash function, as RFC 5929
/// defines `tls-server-end-point`. `None` for signatures without such a one.
fn certificate_digest(certificate: &[u8]) -> Option<Vec<u8>> {
    // Certificate ::= SEQUENCE { contents, SEQUENCE { algorithm, … }, signature }
    let (fields, _) = der_element(certificate, 0x30)?;
    let (_, after_contents) = der_element(fields, 0x30)?;
    let (algorithm, _) = der_element(after_contents, 0x30)?;
    let (identifier, _) = der_element(algorithm, 0x06)?;
    const RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01];
    const ECDSA_SHA2: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03];
    const ECDSA_SHA1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x01];
    let (last, family) = identifier.split_last()?;
    match (family, last) {
        // MD5 and SHA-1 are replaced by SHA-256 here.
        (RSA, 4 | 5 | 11) | (ECDSA_SHA2, 2) => Some(Sha256::digest(certificate).to_vec()),
        (RSA, 12) | (ECDSA_SHA2, 3) => Some(Sha384::digest(certificate).to_vec()),
        (RSA, 13) | (ECDSA_SHA2, 4) => Some(Sha512::digest(certificate).to_vec()),
        _ if identifier == ECDSA_SHA1 => Some(Sha256::digest(certificate).to_vec()),
        _ => None,
    }
}

/// Splits one DER element with this tag into its content and what follows it.
fn der_element(input: &[u8], tag: u8) -> Option<(&[u8], &[u8])> {
    let (&[actual, first], rest) = input.split_first_chunk::<2>()?;
    if actual != tag {
        return None;
    }
    let (length, rest) = if first < 0x80 {
        (usize::from(first), rest)
    } else {
        let (digits, rest) = rest.split_at_checked(usize::from(first & 0x7f))?;
        if digits.len() > 4 {
            return None;
        }
        let length = digits
            .iter()
            .fold(0, |length, digit| length << 8 | usize::from(*digit));
        (length, rest)
    };
    rest.split_at_checked(length)
}

/// Checks a server certificate as far as `sslmode` asks for. The server always
/// has to prove that it holds the certificate's key.
#[derive(Debug)]
struct CertificateCheck {
    provider: Arc<CryptoProvider>,
    authorities: Option<Authorities>,
}

#[derive(Debug)]
struct Authorities {
    chain: Arc<WebPkiServerVerifier>,
    /// A self-signed server certificate is commonly its own authority.
    certificates: Vec<CertificateDer<'static>>,
    check_name: bool,
}

impl CertificateCheck {
    fn trusting(
        provider: &Arc<CryptoProvider>,
        root_certificate: Option<&str>,
        check_name: bool,
    ) -> Result<Self, AddressError> {
        let certificates = match root_certificate {
            None | Some("system") => rustls_native_certs::load_native_certs().certs,
            Some(path) => CertificateDer::pem_file_iter(path)
                .and_then(Iterator::collect)
                .map_err(|error| {
                    AddressError(format!("sslrootcert {path} could not be read: {error}"))
                })?,
        };
        let mut roots = RootCertStore::empty();
        roots.add_parsable_certificates(certificates.iter().cloned());
        let chain =
            WebPkiServerVerifier::builder_with_provider(Arc::new(roots), Arc::clone(provider))
                .build()
                .map_err(|error| {
                    AddressError(format!("no usable certificate authority: {error}"))
                })?;
        Ok(Self {
            provider: Arc::clone(provider),
            authorities: Some(Authorities {
                chain,
                certificates,
                check_name,
            }),
        })
    }
}

impl ServerCertVerifier for CertificateCheck {
    fn verify_server_cert(
        &self,
        certificate: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let Some(authorities) = &self.authorities else {
            return Ok(ServerCertVerified::assertion());
        };
        if authorities.certificates.contains(certificate) {
            if authorities.check_name {
                let parsed = ParsedCertificate::try_from(certificate)?;
                rustls::client::verify_server_name(&parsed, name)?;
            }
            return Ok(ServerCertVerified::assertion());
        }
        match authorities.chain.verify_server_cert(
            certificate,
            intermediates,
            name,
            ocsp_response,
            now,
        ) {
            // The chain is checked first, so only the name is left to differ.
            Err(rustls::Error::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) if !authorities.check_name => Ok(ServerCertVerified::assertion()),
            result => result,
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            certificate,
            signature,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            certificate,
            signature,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Hosts {
        private: Vec<String>,
        public: Vec<String>,
    }

    fn mode(database_url: &str) -> Result<TlsMode, AddressError> {
        let address = DatabaseAddress::parse(database_url)?;
        Ok(match address.config.get_ssl_mode() {
            SslMode::Disable => TlsMode::Disable,
            SslMode::Prefer => TlsMode::Prefer,
            _ => TlsMode::Require,
        })
    }

    #[test]
    fn only_private_hosts_may_be_reached_without_encryption() {
        // The migration and start scripts are held to the same list.
        let hosts: Hosts = serde_json::from_str(include_str!(
            "../../scripts/test-fixtures/database-hosts.json"
        ))
        .unwrap();
        for host in &hosts.private {
            let url = format!("postgres://user:secret@{host}/app");
            assert_eq!(mode(&url), Ok(TlsMode::Prefer), "{host}");
            assert_eq!(
                mode(&format!("{url}?sslmode=disable")),
                Ok(TlsMode::Disable),
                "{host}"
            );
        }
        for host in &hosts.public {
            let url = format!("postgres://user:secret@{host}/app");
            for weak in ["", "?sslmode=allow", "?sslmode=prefer", "?sslmode=require"] {
                assert_eq!(
                    mode(&format!("{url}{weak}")),
                    Ok(TlsMode::Require),
                    "{host}"
                );
            }
            let refused = mode(&format!("{url}?sslmode=disable")).unwrap_err();
            assert!(refused.to_string().contains("must be encrypted"), "{host}");
        }
    }

    #[test]
    fn every_host_of_an_address_counts() {
        assert_eq!(
            mode("postgres://user@localhost,db.example.com/app"),
            Ok(TlsMode::Require)
        );
        assert_eq!(
            mode("postgres://user@db.example.com/app?hostaddr=10.0.0.5"),
            Ok(TlsMode::Prefer)
        );
        assert_eq!(
            mode("host=db.example.com user=app sslmode=prefer"),
            Ok(TlsMode::Require)
        );
        assert!(mode("host=db.example.com user=app sslmode=disable").is_err());
        assert_eq!(
            mode("host=/var/run/postgresql user=app"),
            Ok(TlsMode::Prefer)
        );
    }

    #[test]
    fn tls_options_are_taken_out_of_the_address() {
        let (address, options) = split_tls_options(
            "postgres://user:a?b@db/app?connect_timeout=3&sslmode=verify-ca&sslrootcert=%2Fetc%2Fca.crt&options=-c%20x%3D1",
        )
        .unwrap();
        assert_eq!(
            address,
            "postgres://user:a?b@db/app?connect_timeout=3&options=-c%20x%3D1"
        );
        assert_eq!(options.mode, Some(TlsMode::VerifyCa));
        assert_eq!(options.root_certificate.as_deref(), Some("/etc/ca.crt"));

        // As in libpq, a given authority is checked and the system's needs a name.
        let options = |query: &str| {
            split_tls_options(&format!("postgres://user@db/app?{query}"))
                .map(|(_, options)| options)
        };
        assert_eq!(
            options("sslmode=require&sslrootcert=/ca.crt").unwrap().mode,
            Some(TlsMode::VerifyCa)
        );
        assert_eq!(
            options("sslrootcert=system").unwrap().mode,
            Some(TlsMode::VerifyFull)
        );
        assert!(options("sslmode=require&sslrootcert=system").is_err());
        assert!(options("sslmode=sometimes").is_err());
    }

    #[test]
    fn a_missing_authority_stops_the_start() {
        let refused =
            DatabaseAddress::parse("postgres://user@db/app?sslmode=verify-ca&sslrootcert=/missing")
                .err()
                .unwrap();
        assert!(refused.to_string().contains("/missing"), "{refused}");
    }

    #[test]
    fn channel_binding_uses_the_hash_function_of_the_signature() {
        let certificate = |algorithm: &[u8]| {
            let mut identifier = vec![0x06, algorithm.len() as u8];
            identifier.extend_from_slice(algorithm);
            let mut fields = vec![0x30, 0x00, 0x30, identifier.len() as u8];
            fields.extend_from_slice(&identifier);
            let mut certificate = vec![0x30, 0x81, fields.len() as u8];
            certificate.extend_from_slice(&fields);
            certificate
        };
        let digest_bytes = |algorithm: &[u8]| {
            certificate_digest(&certificate(algorithm)).map(|digest| digest.len())
        };
        let rsa = |last| [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, last];
        let ecdsa = |last| [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, last];
        assert_eq!(digest_bytes(&rsa(5)), Some(32));
        assert_eq!(digest_bytes(&rsa(11)), Some(32));
        assert_eq!(digest_bytes(&rsa(12)), Some(48));
        assert_eq!(digest_bytes(&rsa(13)), Some(64));
        assert_eq!(digest_bytes(&ecdsa(2)), Some(32));
        assert_eq!(digest_bytes(&ecdsa(3)), Some(48));
        assert_eq!(digest_bytes(&ecdsa(4)), Some(64));
        // Ed25519 has no separate hash function.
        assert_eq!(digest_bytes(&[0x2b, 0x65, 0x70]), None);
        assert_eq!(certificate_digest(&[0x30, 0x84, 0xff, 0xff]), None);
        assert_eq!(certificate_digest(&[]), None);
    }

    /// Gives the disposable test server a certificate, connects in every mode
    /// and takes the certificate away again.
    #[actix_web::test]
    #[ignore = "requires an isolated PostgreSQL whose configuration may change"]
    async fn connections_use_the_protection_the_address_asks_for() {
        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let (admin, connection) = DatabaseAddress::parse(&database_url)
            .unwrap()
            .connect()
            .await
            .unwrap();
        actix_web::rt::spawn(async move {
            let _ = connection.await;
        });
        let with = |options: &str| {
            let separator = if database_url.contains('?') { '&' } else { '?' };
            format!("{database_url}{separator}{options}")
        };
        async fn encrypted(database_url: &str) -> Result<bool, String> {
            let address =
                DatabaseAddress::parse(database_url).map_err(|error| error.to_string())?;
            let (client, connection) = address
                .connect()
                .await
                .map_err(|error| format!("{error}: {:?}", std::error::Error::source(&error)))?;
            actix_web::rt::spawn(async move {
                let _ = connection.await;
            });
            let row = client
                .query_one(
                    "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
                    &[],
                )
                .await
                .map_err(|error| error.to_string())?;
            // A cancel request takes the same way as the connection.
            client
                .cancel_token()
                .cancel_query(address.tls.clone())
                .await
                .map_err(|error| error.to_string())?;
            Ok(row.get(0))
        }

        // The usual development server: no TLS at all.
        assert_eq!(encrypted(&database_url).await, Ok(false));
        assert!(encrypted(&with("sslmode=require")).await.is_err());

        let directory: String = admin
            .query_one("SELECT current_setting('data_directory')", &[])
            .await
            .unwrap()
            .get(0);
        // One statement each: ALTER SYSTEM refuses to share a transaction.
        for statement in [
            format!(
                "COPY (SELECT 1) TO PROGRAM 'openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=database.test -addext subjectAltName=DNS:database.test -keyout {directory}/test-tls.key -out {directory}/test-tls.crt 2>/dev/null && chmod 600 {directory}/test-tls.key'"
            ),
            "ALTER SYSTEM SET ssl_cert_file = 'test-tls.crt'".to_owned(),
            "ALTER SYSTEM SET ssl_key_file = 'test-tls.key'".to_owned(),
            "ALTER SYSTEM SET ssl = on".to_owned(),
            "SELECT pg_reload_conf()".to_owned(),
        ] {
            admin.batch_execute(&statement).await.unwrap();
        }
        let certificate: String = admin
            .query_one("SELECT pg_read_file('test-tls.crt')", &[])
            .await
            .unwrap()
            .get(0);
        let trusted = std::env::temp_dir().join(format!("aeralyth-tls-{}.crt", std::process::id()));
        std::fs::write(&trusted, certificate).unwrap();
        let trusted = trusted.to_str().unwrap().to_owned();
        for _ in 0..50 {
            if encrypted(&with("sslmode=require")).await.is_ok() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }

        let results = [
            encrypted(&database_url).await,
            encrypted(&with("sslmode=require")).await,
            encrypted(&with("sslmode=require&channel_binding=require")).await,
            encrypted(&with("sslmode=disable")).await,
            encrypted(&with(&format!("sslmode=verify-ca&sslrootcert={trusted}"))).await,
        ];
        let unknown_authority = encrypted(&with("sslmode=verify-ca")).await;
        let wrong_name =
            encrypted(&with(&format!("sslmode=verify-full&sslrootcert={trusted}"))).await;

        for setting in ["ssl", "ssl_cert_file", "ssl_key_file"] {
            admin
                .batch_execute(&format!("ALTER SYSTEM RESET {setting}"))
                .await
                .unwrap();
        }
        admin
            .batch_execute("SELECT pg_reload_conf()")
            .await
            .unwrap();
        std::fs::remove_file(&trusted).unwrap();

        assert_eq!(results, [Ok(true), Ok(true), Ok(true), Ok(false), Ok(true)]);
        assert!(unknown_authority.is_err());
        // The server is reached by another name than its certificate has.
        assert!(wrong_name.is_err());
    }
}
