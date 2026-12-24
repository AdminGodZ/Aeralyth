use std::env;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use sha2::Sha256;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum E2eeMode {
    Migrate,
    Required,
}

impl E2eeMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Migrate => "migrate",
            Self::Required => "required",
        }
    }

    /// Whether new plaintext content may be written. It may not, in either
    /// mode: `migrate` only keeps plaintext from an earlier deployment
    /// readable until it is converted. The legacy upload and share handlers
    /// ask this first, so the rest of their bodies no longer runs.
    pub fn accepts_plaintext_writes(self) -> bool {
        match self {
            Self::Migrate | Self::Required => false,
        }
    }
}

/// Keys for what signing in needs besides the made-up salts, one for each use.
/// They are derived from the configured secret and lead back neither to it nor
/// to each other.
#[derive(Clone)]
pub struct SignInKeys {
    /// Signs the cookie of a browser that signed in before.
    pub device: [u8; 32],
    /// Hashes the networks accounts were signed in to from.
    pub source: [u8; 32],
    /// Hashes the client addresses in the log.
    pub log: [u8; 32],
}

impl SignInKeys {
    fn derive(secret: &str) -> Self {
        let key = |label: &[u8]| {
            let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
                .expect("HMAC accepts keys of any length");
            mac.update(label);
            mac.finalize().into_bytes().into()
        };
        Self {
            device: key(b"aeralyth/key/login-device/v1"),
            source: key(b"aeralyth/key/login-source/v1"),
            log: key(b"aeralyth/key/client-log/v1"),
        }
    }
}

#[derive(Clone)]
pub struct Config {
    host: String,
    port: u16,
    pub database_url: String,
    pub database_pool_max: usize,
    pub database_pool_min: usize,
    pub database_pool_queue_capacity: usize,
    pub database_maintenance_pool_max: usize,
    pub database_maintenance_pool_min: usize,
    pub database_maintenance_pool_queue_capacity: usize,
    pub database_pool_wait_ms: u64,
    pub database_connection_max_lifetime_seconds: u64,
    pub database_connection_lifetime_jitter_seconds: u64,
    pub password_workers: usize,
    pub password_queue_capacity: usize,
    pub login_attempts_per_address_minute: u32,
    pub login_attempts_per_account_minute: u32,
    /// What everyone behind one address may request without a session.
    pub visitor_requests_per_address_minute: u32,
    pub upload_control_concurrency: usize,
    pub upload_control_per_user: usize,
    pub recursive_operation_concurrency: usize,
    pub recursive_operation_per_user: usize,
    pub recursive_operation_queue_capacity: usize,
    pub recursive_operation_per_user_queue_capacity: usize,
    pub storage_operation_concurrency: usize,
    pub storage_operation_per_user: usize,
    pub storage_operation_queue_capacity: usize,
    pub storage_operation_per_user_queue_capacity: usize,
    pub metrics_token: Option<String>,
    pub request_slow_ms: u64,
    pub request_success_sample_rate: usize,
    pub structured_logs: bool,
    pub cookie_secure: bool,
    pub storage_path: String,
    pub storage_backend: String,
    pub storage_quota_bytes: u64,
    /// What one account's folders, record versions and shares may take in the
    /// database, where the storage quota does not count.
    pub metadata_quota_bytes: u64,
    pub storage_presign_seconds: u64,
    pub storage_download_presign_seconds: u64,
    pub storage_multipart_threshold_bytes: u64,
    pub storage_multipart_part_bytes: u64,
    pub storage_multipart_orphan_grace_seconds: u64,
    pub storage_maintenance_concurrency: usize,
    pub e2ee_mode: E2eeMode,
    /// Makes the tokens of older share links and the salts announced for names
    /// without an account. Both have to stay the same, so they keep using the
    /// configured secret itself, each under a label of its own.
    pub share_link_secret: String,
    pub sign_in_keys: SignInKeys,
    pub s3_bucket: Option<String>,
    pub s3_endpoint: Option<String>,
    pub s3_region: String,
    pub s3_access_key_id: Option<String>,
    pub s3_secret_access_key: Option<String>,
    pub s3_force_path_style: bool,
    pub s3_abort_incomplete_multipart_days: Option<u64>,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let host = env::var("AERALYTH_API_HOST").unwrap_or_else(|_| "0.0.0.0".to_owned());
        let port = env::var("AERALYTH_API_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(8080);
        let configured_database_url = env::var("DATABASE_URL")
            .ok()
            .filter(|value| !value.trim().is_empty());
        let database_url = configured_database_url
            .unwrap_or_else(|| "postgres://aeralyth:aeralyth@127.0.0.1:5432/aeralyth".to_owned());
        let database_pool_max = env_usize("AERALYTH_DB_POOL_MAX", 8, 1, 32);
        // Opening the drive sends about five requests at once. Each connection
        // kept open costs PostgreSQL about 7 MB.
        let database_pool_min = env_usize(
            "AERALYTH_DB_POOL_MIN",
            4.min(database_pool_max),
            0,
            database_pool_max,
        );
        let database_pool_queue_capacity = env_usize(
            "AERALYTH_DB_POOL_QUEUE_CAPACITY",
            database_pool_max.saturating_mul(8),
            database_pool_max,
            1_024,
        );
        let database_maintenance_pool_max = env_usize("AERALYTH_DB_MAINTENANCE_POOL_MAX", 2, 1, 8);
        let database_maintenance_pool_min = env_usize(
            "AERALYTH_DB_MAINTENANCE_POOL_MIN",
            1,
            0,
            database_maintenance_pool_max,
        );
        let database_maintenance_pool_queue_capacity = env_usize(
            "AERALYTH_DB_MAINTENANCE_POOL_QUEUE_CAPACITY",
            database_maintenance_pool_max.saturating_mul(8),
            database_maintenance_pool_max,
            128,
        );
        let database_pool_wait_ms = env_u64("AERALYTH_DB_POOL_WAIT_MS", 1_000, 100, 30_000);
        let password_workers = env_usize("AERALYTH_PASSWORD_WORKERS", 2, 1, 8);
        let password_queue_capacity = env_usize(
            "AERALYTH_PASSWORD_QUEUE_CAPACITY",
            16,
            password_workers,
            256,
        );
        let upload_control_concurrency = env_usize("AERALYTH_UPLOAD_CONTROL_CONCURRENCY", 8, 1, 64);
        let upload_control_per_user = env_usize(
            "AERALYTH_UPLOAD_CONTROL_PER_USER",
            3,
            1,
            upload_control_concurrency,
        );
        let recursive_operation_concurrency = env_usize(
            "AERALYTH_RECURSIVE_OPERATION_CONCURRENCY",
            default_recursive_operation_concurrency(database_pool_max),
            1,
            16,
        );
        let recursive_operation_per_user = env_usize(
            "AERALYTH_RECURSIVE_OPERATION_PER_USER",
            2.min(recursive_operation_concurrency),
            1,
            recursive_operation_concurrency,
        );
        let recursive_operation_queue_capacity = env_usize(
            "AERALYTH_RECURSIVE_OPERATION_QUEUE_CAPACITY",
            recursive_operation_concurrency.saturating_mul(8),
            recursive_operation_concurrency,
            128,
        );
        let recursive_operation_per_user_queue_capacity = env_usize(
            "AERALYTH_RECURSIVE_OPERATION_PER_USER_QUEUE_CAPACITY",
            // Waiting requests hold no database connection. A folder upload or
            // an MCP search lists six folders at once, and pages opened next
            // to it must not be turned away.
            recursive_operation_per_user
                .saturating_mul(8)
                .min(recursive_operation_queue_capacity),
            recursive_operation_per_user,
            recursive_operation_queue_capacity,
        );
        let storage_operation_concurrency =
            env_usize("AERALYTH_STORAGE_OPERATION_CONCURRENCY", 16, 1, 128);
        let storage_operation_per_user = env_usize(
            "AERALYTH_STORAGE_OPERATION_PER_USER",
            8,
            1,
            storage_operation_concurrency,
        );
        let storage_operation_queue_capacity = env_usize(
            "AERALYTH_STORAGE_OPERATION_QUEUE_CAPACITY",
            storage_operation_concurrency.saturating_mul(2),
            storage_operation_concurrency,
            512,
        );
        let storage_operation_per_user_queue_capacity = env_usize(
            "AERALYTH_STORAGE_OPERATION_PER_USER_QUEUE_CAPACITY",
            storage_operation_per_user.saturating_mul(2),
            storage_operation_per_user,
            storage_operation_queue_capacity,
        );
        let cookie_secure = env::var("AERALYTH_COOKIE_SECURE")
            .map(|value| matches!(value.as_str(), "1" | "true" | "TRUE" | "yes" | "YES"))
            .unwrap_or_else(|_| !cfg!(debug_assertions));
        let storage_path =
            env::var("AERALYTH_STORAGE_PATH").unwrap_or_else(|_| "./data/files".to_owned());
        let s3_bucket = first_env(&["AERALYTH_S3_BUCKET", "AWS_S3_BUCKET_NAME", "BUCKET"]);
        let s3_endpoint = first_env(&["AERALYTH_S3_ENDPOINT", "AWS_ENDPOINT_URL", "ENDPOINT"]);
        let s3_access_key_id = first_env(&["AWS_ACCESS_KEY_ID", "ACCESS_KEY_ID"]);
        let s3_secret_access_key = first_env(&["AWS_SECRET_ACCESS_KEY", "SECRET_ACCESS_KEY"]);
        let explicit_storage_backend = env::var("AERALYTH_STORAGE_BACKEND")
            .ok()
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty());
        let s3_configured = s3_bucket.is_some()
            && s3_endpoint.is_some()
            && s3_access_key_id.is_some()
            && s3_secret_access_key.is_some();
        let is_production = env::var("AERALYTH_ENV")
            .map(|value| value.eq_ignore_ascii_case("production"))
            .unwrap_or(false)
            || first_env(&["RAILWAY_ENVIRONMENT_ID", "RAILWAY_PROJECT_ID"]).is_some();
        let metrics_token = first_env(&["AERALYTH_METRICS_TOKEN"]);
        if metrics_token.as_ref().is_some_and(|token| token.len() < 32) {
            return Err("AERALYTH_METRICS_TOKEN must contain at least 32 bytes".to_owned());
        }
        let share_link_secret = match first_env(&["AERALYTH_SHARE_LINK_SECRET"]) {
            Some(secret) => secret,
            None if is_production => {
                return Err(
                    "AERALYTH_SHARE_LINK_SECRET is required in production and must contain at least 32 bytes"
                        .to_owned(),
                );
            }
            None => random_secret()?,
        };
        if share_link_secret.len() < 32 {
            return Err("AERALYTH_SHARE_LINK_SECRET must contain at least 32 bytes".to_owned());
        }
        let storage_backend = match explicit_storage_backend.as_deref() {
            Some("s3") if s3_configured => "s3".to_owned(),
            Some("s3") => {
                return Err(
                    "AERALYTH_STORAGE_BACKEND=s3 requires bucket, endpoint, and credentials"
                        .to_owned(),
                );
            }
            Some("local") if !is_production => "local".to_owned(),
            Some("local") => {
                return Err("local object storage is not allowed in production".to_owned());
            }
            Some(value) => {
                return Err(format!(
                    "unsupported AERALYTH_STORAGE_BACKEND value: {value}"
                ));
            }
            None if is_production => {
                return Err(
                    "AERALYTH_STORAGE_BACKEND=s3 must be set explicitly in production".to_owned(),
                );
            }
            None if s3_configured => "s3".to_owned(),
            None => "local".to_owned(),
        };
        let e2ee_mode = parse_e2ee_mode(env::var("AERALYTH_E2EE_MODE").ok().as_deref())?;

        // Encrypted uploads go from the browser straight to the bucket, so the
        // API cannot serve them from local disk. Unit tests load this
        // configuration without a bucket and swap in their own fixture.
        if storage_backend != "s3" && !cfg!(test) {
            return Err(
                "end-to-end encryption requires S3 object storage; set AERALYTH_STORAGE_BACKEND=s3 with a bucket, endpoint and credentials"
                    .to_owned(),
            );
        }
        let s3_region = first_env(&["AERALYTH_S3_REGION", "AWS_DEFAULT_REGION", "REGION"])
            .unwrap_or_else(|| "auto".to_owned());
        let s3_force_path_style = first_env(&["AERALYTH_S3_URL_STYLE", "AWS_S3_URL_STYLE"])
            .map(|value| value.eq_ignore_ascii_case("path"))
            .unwrap_or(false);
        let storage_presign_seconds = env_u64("AERALYTH_STORAGE_PRESIGN_SECONDS", 900, 60, 3_600);
        // A download address keeps working after its share has ended, so it
        // lives only long enough to start a request. Clients ask for the next.
        let storage_download_presign_seconds =
            env_u64("AERALYTH_STORAGE_DOWNLOAD_PRESIGN_SECONDS", 120, 60, 3_600);
        let storage_multipart_orphan_grace_seconds = env_u64(
            "AERALYTH_MULTIPART_ORPHAN_GRACE_SECONDS",
            60 * 60,
            5 * 60,
            7 * 24 * 60 * 60,
        );
        let s3_abort_incomplete_multipart_days =
            env_optional_u64("AERALYTH_S3_ABORT_INCOMPLETE_MULTIPART_DAYS", 2, 3_650)?;
        if let Some(days) = s3_abort_incomplete_multipart_days {
            let lifecycle_age_seconds = days.saturating_mul(24 * 60 * 60);
            let minimum_safe_age_seconds = storage_multipart_orphan_grace_seconds
                .max(storage_presign_seconds)
                .max(24 * 60 * 60);
            if lifecycle_age_seconds <= minimum_safe_age_seconds {
                return Err(format!(
                    "AERALYTH_S3_ABORT_INCOMPLETE_MULTIPART_DAYS must exceed the longest valid upload or orphan grace period ({minimum_safe_age_seconds} seconds)"
                ));
            }
            if s3_endpoint
                .as_deref()
                .is_some_and(is_railway_bucket_endpoint)
            {
                return Err(
                    "Railway Storage Buckets do not support bucket lifecycle configuration; leave AERALYTH_S3_ABORT_INCOMPLETE_MULTIPART_DAYS unset and retain application reconciliation"
                        .to_owned(),
                );
            }
        }

        Ok(Self {
            host,
            port,
            database_url,
            database_pool_max,
            database_pool_min,
            database_pool_queue_capacity,
            database_maintenance_pool_max,
            database_maintenance_pool_min,
            database_maintenance_pool_queue_capacity,
            database_pool_wait_ms,
            database_connection_max_lifetime_seconds: env_u64(
                "AERALYTH_DB_CONNECTION_MAX_LIFETIME_SECONDS",
                30 * 60,
                10 * 60,
                24 * 60 * 60,
            ),
            database_connection_lifetime_jitter_seconds: env_u64(
                "AERALYTH_DB_CONNECTION_LIFETIME_JITTER_SECONDS",
                10 * 60,
                0,
                60 * 60,
            ),
            password_workers,
            password_queue_capacity,
            login_attempts_per_address_minute: env_u32(
                "AERALYTH_LOGIN_ATTEMPTS_PER_ADDRESS_MINUTE",
                60,
                1,
                10_000,
            ),
            login_attempts_per_account_minute: env_u32(
                "AERALYTH_LOGIN_ATTEMPTS_PER_ACCOUNT_MINUTE",
                10,
                1,
                1_000,
            ),
            // Downloading a shared folder with many small files asks for about a
            // hundred a second, and several visitors may share an address.
            visitor_requests_per_address_minute: env_u32(
                "AERALYTH_VISITOR_REQUESTS_PER_ADDRESS_MINUTE",
                12_000,
                60,
                1_000_000,
            ),
            upload_control_concurrency,
            upload_control_per_user,
            recursive_operation_concurrency,
            recursive_operation_per_user,
            recursive_operation_queue_capacity,
            recursive_operation_per_user_queue_capacity,
            storage_operation_concurrency,
            storage_operation_per_user,
            storage_operation_queue_capacity,
            storage_operation_per_user_queue_capacity,
            metrics_token,
            request_slow_ms: env_u64("AERALYTH_REQUEST_SLOW_MS", 500, 1, 60_000),
            request_success_sample_rate: env_usize(
                "AERALYTH_REQUEST_SUCCESS_SAMPLE_RATE",
                100,
                1,
                1_000_000,
            ),
            structured_logs: env::var("AERALYTH_STRUCTURED_LOGS")
                .map(|value| matches!(value.as_str(), "1" | "true" | "TRUE" | "yes" | "YES"))
                .unwrap_or(is_production),
            cookie_secure,
            storage_path,
            storage_backend,
            storage_quota_bytes: env_u64(
                "AERALYTH_STORAGE_QUOTA_BYTES",
                10 * 1024 * 1024 * 1024,
                1024 * 1024,
                u64::MAX,
            ),
            metadata_quota_bytes: env_u64(
                "AERALYTH_METADATA_QUOTA_BYTES",
                2 * 1024 * 1024 * 1024,
                16 * 1024 * 1024,
                u64::MAX,
            ),
            storage_presign_seconds,
            storage_download_presign_seconds,
            storage_multipart_threshold_bytes: env_u64(
                "AERALYTH_MULTIPART_THRESHOLD_BYTES",
                100 * 1024 * 1024,
                5 * 1024 * 1024,
                2 * 1024 * 1024 * 1024,
            ),
            storage_multipart_part_bytes: env_u64(
                "AERALYTH_MULTIPART_PART_BYTES",
                64 * 1024 * 1024,
                5 * 1024 * 1024,
                512 * 1024 * 1024,
            ),
            storage_multipart_orphan_grace_seconds,
            storage_maintenance_concurrency: env_usize(
                "AERALYTH_STORAGE_MAINTENANCE_CONCURRENCY",
                8,
                1,
                32,
            ),
            e2ee_mode,
            sign_in_keys: SignInKeys::derive(&share_link_secret),
            share_link_secret,
            s3_bucket,
            s3_endpoint,
            s3_region,
            s3_access_key_id,
            s3_secret_access_key,
            s3_force_path_style,
            s3_abort_incomplete_multipart_days,
        })
    }

    pub fn bind_addr(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }
}

/// Stored content is always end-to-end encrypted. The two modes only differ in
/// whether plaintext left over from before encryption may still be migrated.
fn parse_e2ee_mode(value: Option<&str>) -> Result<E2eeMode, String> {
    match value
        .unwrap_or("migrate")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "" | "migrate" => Ok(E2eeMode::Migrate),
        "required" => Ok(E2eeMode::Required),
        "off" => Err(
            "AERALYTH_E2EE_MODE=off is no longer supported: end-to-end encryption cannot be turned off. Use migrate while plaintext from an earlier deployment is being converted, or required"
                .to_owned(),
        ),
        value => Err(format!("unsupported AERALYTH_E2EE_MODE value: {value}")),
    }
}

/// Stands in for a secret that is not configured, until the process ends.
fn random_secret() -> Result<String, String> {
    let mut secret = [0_u8; 32];
    getrandom::fill(&mut secret).map_err(|error| format!("no random secret: {error}"))?;
    Ok(URL_SAFE_NO_PAD.encode(secret))
}

fn first_env(names: &[&str]) -> Option<String> {
    names.iter().find_map(|name| {
        env::var(name)
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    })
}

fn env_usize(name: &str, default: usize, min: usize, max: usize) -> usize {
    env::var(name)
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .map(|value| value.clamp(min, max))
        .unwrap_or(default)
}

fn env_u64(name: &str, default: u64, min: u64, max: u64) -> u64 {
    env::var(name)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(|value| value.clamp(min, max))
        .unwrap_or(default)
}

fn env_optional_u64(name: &str, min: u64, max: u64) -> Result<Option<u64>, String> {
    let Some(value) = env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    let parsed = value
        .parse::<u64>()
        .map_err(|_| format!("{name} must be an integer between {min} and {max}"))?;
    if !(min..=max).contains(&parsed) {
        return Err(format!("{name} must be between {min} and {max}"));
    }
    Ok(Some(parsed))
}

fn is_railway_bucket_endpoint(endpoint: &str) -> bool {
    endpoint
        .split_once("://")
        .map_or(endpoint, |(_, authority)| authority)
        .split('/')
        .next()
        .is_some_and(|authority| {
            authority == "storage.railway.app" || authority.ends_with(".up.railway.app")
        })
}

/// Admitted traversals each hold a request connection while they query, so the default budget
/// leaves two request connections free for session lookups and other short handlers.
fn default_recursive_operation_concurrency(database_pool_max: usize) -> usize {
    database_pool_max.saturating_sub(2).clamp(2, 16)
}

fn env_u32(name: &str, default: u32, min: u32, max: u32) -> u32 {
    env::var(name)
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .map(|value| value.clamp(min, max))
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::{
        E2eeMode, SignInKeys, default_recursive_operation_concurrency, is_railway_bucket_endpoint,
        parse_e2ee_mode, random_secret,
    };
    use crate::state::QueuedMutationLimiter;
    use std::time::Duration;
    use tokio::time::timeout;

    #[test]
    fn end_to_end_encryption_cannot_be_turned_off() {
        assert_eq!(parse_e2ee_mode(None), Ok(E2eeMode::Migrate));
        assert_eq!(parse_e2ee_mode(Some("")), Ok(E2eeMode::Migrate));
        assert_eq!(parse_e2ee_mode(Some(" Migrate ")), Ok(E2eeMode::Migrate));
        assert_eq!(parse_e2ee_mode(Some("required")), Ok(E2eeMode::Required));
        for rejected in ["off", "OFF", "disabled", "false"] {
            assert!(parse_e2ee_mode(Some(rejected)).is_err(), "{rejected}");
        }
        assert!(
            parse_e2ee_mode(Some("off"))
                .unwrap_err()
                .contains("cannot be turned off")
        );
        for mode in [E2eeMode::Migrate, E2eeMode::Required] {
            assert!(!mode.accepts_plaintext_writes());
        }
    }

    #[test]
    fn every_use_of_the_sign_in_secret_has_a_key_of_its_own() {
        let secret = "a configured secret of 32 bytes!";
        let keys = SignInKeys::derive(secret);
        let again = SignInKeys::derive(secret);
        assert_eq!(keys.device, again.device);

        let other = SignInKeys::derive("another configured secret, 32 b!");
        let all = [
            keys.device,
            keys.source,
            keys.log,
            other.device,
            other.source,
            other.log,
        ];
        for (index, key) in all.iter().enumerate() {
            assert_ne!(key, secret.as_bytes());
            assert!(!all[index + 1..].contains(key));
        }
    }

    #[test]
    fn a_secret_that_is_not_configured_is_random() {
        let secret = random_secret().unwrap();
        assert!(secret.len() >= 32);
        assert_ne!(secret, random_secret().unwrap());
        // Nothing else the configuration knows may stand in for it.
        let source = include_str!("config.rs");
        assert!(!source.contains(&["database_url", ".clone()"].concat()));
    }

    #[test]
    fn plaintext_write_handlers_stop_before_doing_any_work() {
        let files = include_str!("routes/files.rs");
        for (handler, next) in [
            (
                "pub async fn create_folder_manifest(",
                "pub async fn init_upload(",
            ),
            ("pub async fn init_upload(", "pub async fn upload_content("),
            ("pub async fn share(", "pub async fn unshare("),
        ] {
            let body = files
                .split_once(handler)
                .and_then(|(_, tail)| tail.split_once(next))
                .map(|(body, _)| body)
                .expect("legacy write handlers should remain inspectable");
            let gate = body
                .find("if !state.config.e2ee_mode.accepts_plaintext_writes() {")
                .unwrap_or_else(|| panic!("{handler} must refuse plaintext writes"));
            for work in ["parse_json_body", "state.db", "path.into_inner()"] {
                assert!(
                    body.find(work).is_none_or(|position| position > gate),
                    "{handler} reaches {work} before refusing"
                );
            }
        }
    }

    #[test]
    fn default_traversal_budget_scales_with_the_request_pool() {
        assert_eq!(default_recursive_operation_concurrency(1), 2);
        assert_eq!(default_recursive_operation_concurrency(4), 2);
        assert_eq!(default_recursive_operation_concurrency(8), 6);
        assert_eq!(default_recursive_operation_concurrency(32), 16);
    }

    #[actix_web::test]
    async fn default_traversal_budget_runs_concurrent_browsing_per_user_and_across_users() {
        let workers = default_recursive_operation_concurrency(8);
        let per_user = 2.min(workers);
        let (interactive, bulk) =
            QueuedMutationLimiter::partition(workers, per_user, workers * 4, per_user * 4);
        let wait = Duration::from_millis(100);

        let first = timeout(wait, interactive.acquire("user")).await.unwrap();
        let second = timeout(wait, interactive.acquire("user"))
            .await
            .expect("one user can open a folder while a download is admitted")
            .unwrap();
        let other = timeout(wait, interactive.acquire("other-user"))
            .await
            .expect("other users are not serialized behind one user's browsing")
            .unwrap();
        let held_bulk = timeout(wait, bulk.acquire("user"))
            .await
            .expect("bulk keeps its own workers")
            .unwrap();
        drop((first.unwrap(), second, other, held_bulk));
    }

    #[test]
    fn recognizes_only_railway_bucket_hosts_for_lifecycle_guarding() {
        assert!(is_railway_bucket_endpoint(
            "https://example-bucket.up.railway.app"
        ));
        assert!(is_railway_bucket_endpoint("https://storage.railway.app"));
        assert!(is_railway_bucket_endpoint(
            "example-bucket.up.railway.app/path"
        ));
        assert!(!is_railway_bucket_endpoint(
            "https://s3.us-east-1.amazonaws.com"
        ));
        assert!(!is_railway_bucket_endpoint(
            "https://up.railway.app.example.com"
        ));
    }
}
