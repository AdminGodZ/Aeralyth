use std::error::Error as StdError;
use std::fmt;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

// One-password credentials are 32-byte Argon2id outputs derived in the browser, so
// bcrypt only adds a cheap server-side layer. Raw legacy passwords get no client
// stretching and need a real work factor.
const BCRYPT_COST: u32 = 6;
const LEGACY_PASSWORD_BCRYPT_COST: u32 = 12;
const DUMMY_PASSWORD: &str = "aeralyth-invalid-login";
/// How long a wrong raw password takes, well above `RAW_ROUNDS_PER_NAME` slow
/// hashes.
pub const RAW_PASSWORD_REFUSAL_TIME: Duration =
    Duration::from_millis(if cfg!(test) { 60 } else { 1_000 });
/// Raw passwords that are checked or wait for their refusal at the same time.
/// Waiting costs no processor time, so there is room for many.
const RAW_PASSWORD_PLACES: usize = 256;
/// How often one name may fill all workers for raw passwords at the same time.
const RAW_ROUNDS_PER_NAME: usize = 2;

#[derive(Clone)]
pub struct PasswordService {
    workers: Arc<Semaphore>,
    admission: Arc<Semaphore>,
    raw_workers: Arc<Semaphore>,
    raw_places: RawPlaces,
    dummy_hash: Arc<str>,
}

#[derive(Debug)]
pub enum PasswordError {
    Busy,
    Bcrypt(bcrypt::BcryptError),
    Worker(tokio::task::JoinError),
}

impl fmt::Display for PasswordError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy => formatter.write_str("password worker queue is full"),
            Self::Bcrypt(error) => write!(formatter, "password operation failed: {error}"),
            Self::Worker(error) => write!(formatter, "password worker failed: {error}"),
        }
    }
}

impl StdError for PasswordError {}

impl PasswordService {
    pub fn new(worker_count: usize, queue_capacity: usize) -> Result<Self, PasswordError> {
        assert!(worker_count > 0 && queue_capacity >= worker_count);
        let dummy_hash = bcrypt::hash(DUMMY_PASSWORD, BCRYPT_COST)
            .map_err(PasswordError::Bcrypt)?
            .into();

        Ok(Self {
            workers: Arc::new(Semaphore::new(worker_count)),
            admission: Arc::new(Semaphore::new(queue_capacity)),
            raw_workers: Arc::new(Semaphore::new(worker_count)),
            raw_places: RawPlaces {
                names: Arc::default(),
                per_name: worker_count * RAW_ROUNDS_PER_NAME,
            },
            dummy_hash,
        })
    }

    /// Hash a client-derived one-password credential.
    pub async fn hash(&self, credential: &str) -> Result<String, PasswordError> {
        let credential = credential.to_owned();
        self.run(move || bcrypt::hash(credential, BCRYPT_COST))
            .await
    }

    /// Hash a raw human password for a legacy (`auth_version = 0`) account.
    pub async fn hash_legacy_password(&self, password: &str) -> Result<String, PasswordError> {
        let password = password.to_owned();
        self.run(move || bcrypt::hash(password, LEGACY_PASSWORD_BCRYPT_COST))
            .await
    }

    pub async fn verify_candidate(
        &self,
        password: &str,
        stored_hash: Option<&str>,
    ) -> Result<bool, PasswordError> {
        let has_candidate = stored_hash.is_some();
        let password = password.to_owned();
        let stored_hash = stored_hash.unwrap_or(&self.dummy_hash).to_owned();
        let verified = self
            .run(move || bcrypt::verify(password, &stored_hash))
            .await?;
        Ok(has_candidate && verified)
    }

    /// Checks a raw password at sign-in. `stored_hash` is `None` for a name that
    /// does not have the older sign-in.
    ///
    /// Which names those are must not show. A refusal therefore takes a fixed
    /// time, whether there was a hash to check or not and even if the client is
    /// gone. One name cannot have more attempts at once than can be checked in
    /// that time, and every attempt takes its turn at the workers, so a queue
    /// there delays all names alike.
    ///
    /// Only passwords with a hash keep a worker busy. Names that do not exist
    /// never make the others wait, and credentials have workers of their own.
    pub async fn verify_raw_password(
        &self,
        name: &str,
        password: &str,
        stored_hash: Option<&str>,
    ) -> Result<bool, PasswordError> {
        let place = self.raw_places.take(name).ok_or(PasswordError::Busy)?;
        let workers = Arc::clone(&self.raw_workers);
        let password = password.to_owned();
        let stored_hash = stored_hash.map(str::to_owned);

        tokio::spawn(async move {
            let _place = place;
            let refusal = tokio::time::Instant::now() + RAW_PASSWORD_REFUSAL_TIME;
            let worker = workers
                .acquire_owned()
                .await
                .expect("password worker semaphore is never closed");
            let verified = match stored_hash {
                Some(stored_hash) => tokio::task::spawn_blocking(move || {
                    let _worker = worker;
                    bcrypt::verify(password, &stored_hash)
                })
                .await
                .map_err(PasswordError::Worker)?
                .map_err(PasswordError::Bcrypt)?,
                None => {
                    drop(worker);
                    false
                }
            };
            if !verified {
                tokio::time::sleep_until(refusal).await;
            }
            Ok(verified)
        })
        .await
        .map_err(PasswordError::Worker)?
    }

    async fn run<T, Operation>(&self, operation: Operation) -> Result<T, PasswordError>
    where
        T: Send + 'static,
        Operation: FnOnce() -> Result<T, bcrypt::BcryptError> + Send + 'static,
    {
        let admission = Arc::clone(&self.admission)
            .try_acquire_owned()
            .map_err(|_| PasswordError::Busy)?;
        let worker = Arc::clone(&self.workers)
            .acquire_owned()
            .await
            .expect("password worker semaphore is never closed");

        tokio::task::spawn_blocking(move || {
            let _admission = admission;
            let _worker = worker;
            operation()
        })
        .await
        .map_err(PasswordError::Worker)?
        .map_err(PasswordError::Bcrypt)
    }
}

/// The names whose raw passwords are being checked or refused, one entry each.
#[derive(Clone)]
struct RawPlaces {
    names: Arc<Mutex<Vec<String>>>,
    per_name: usize,
}

struct RawPlace {
    names: Arc<Mutex<Vec<String>>>,
    name: String,
}

impl RawPlaces {
    fn take(&self, name: &str) -> Option<RawPlace> {
        let mut names = lock_names(&self.names);
        let of_this_name = names.iter().filter(|taken| *taken == name).count();
        if names.len() >= RAW_PASSWORD_PLACES || of_this_name >= self.per_name {
            return None;
        }
        names.push(name.to_owned());
        Some(RawPlace {
            names: Arc::clone(&self.names),
            name: name.to_owned(),
        })
    }
}

impl Drop for RawPlace {
    fn drop(&mut self) {
        let mut names = lock_names(&self.names);
        if let Some(index) = names.iter().position(|taken| *taken == self.name) {
            names.swap_remove(index);
        }
    }
}

fn lock_names(names: &Mutex<Vec<String>>) -> MutexGuard<'_, Vec<String>> {
    names
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Names a browser that signed in before. It comes from a signed cookie.
pub type DeviceId = [u8; 16];

/// Bounds login attempts within one window. A source is one IPv4 address or
/// one IPv6 /64.
///
/// Its own budgets count every attempt: all it makes, and those on one account,
/// which is what slows guessing. The budgets it shares with others count only
/// wrong passwords: the wider IPv6 networks it is in, and the account across
/// all sources, which bounds guessing from many places at once. An attempt that
/// a source's own budgets refuse never reaches a shared one, so filling the
/// account's ceiling takes that many sources in several networks.
///
/// Strangers can still fill a shared budget. A source that signed in to the
/// account before is therefore not held to those: a browser proves it with its
/// device cookie and gets budgets nobody else can touch, and for any other
/// client the caller looks for a session from the same source. The number of
/// device ids an account has only grows with successful sign-ins.
#[derive(Clone)]
pub struct LoginRateLimiter {
    table: Arc<Mutex<AttemptTable>>,
    key_secret: [u8; 32],
    per_source: u32,
    per_account_source: u32,
}

/// How many sources may each spend their own budget on one account before the
/// account stops accepting attempts from strangers for the rest of the window.
const ACCOUNT_SOURCE_FANOUT: u32 = 10;

/// IPv6 networks one customer may hold in full, and how many times the budget
/// of a single /64 each gets. All stay well below `ACCOUNT_SOURCE_FANOUT`, so
/// one allocation cannot fill an account's ceiling.
const WIDER_IPV6_NETWORKS: [(u8, u32); 2] = [(56, 2), (48, 4)];

pub enum LoginAdmission {
    Allowed(LoginAttempt),
    /// A budget shared with strangers is used up. Only a source that signed in
    /// to this account before may go ahead with the attempt.
    KnownSourceOnly(LoginAttempt),
    Refused,
}

/// An admitted attempt. It counts as a wrong password from the start, so that
/// attempts in parallel cannot pass a limit together.
#[must_use]
pub struct LoginAttempt {
    table: Arc<Mutex<AttemptTable>>,
    shared: Vec<(AttemptKey, Instant)>,
}

impl LoginAttempt {
    /// Takes the attempt off the shared budgets again, because it did not end
    /// with a wrong password.
    pub fn give_back(self) {
        let mut table = lock_table(&self.table);
        for (key, started_at) in &self.shared {
            table.give_back(key, *started_at);
        }
    }
}

/// What a counter counts. Only its hash is kept.
enum Budget<'a> {
    Network(Network),
    AccountNetwork(&'a str, Network),
    Account(&'a str),
    Device(&'a DeviceId),
    DeviceNetwork(&'a str, Network),
}

#[derive(Clone, Copy)]
struct Network {
    address: IpAddr,
    prefix: u8,
}

impl Network {
    fn source(address: IpAddr) -> Self {
        let address = rate_limit_address(address);
        Self {
            address,
            prefix: if address.is_ipv4() { 32 } else { 64 },
        }
    }
}

impl LoginRateLimiter {
    pub fn new(window: Duration, per_source: u32, per_account_source: u32) -> Self {
        assert!(!window.is_zero() && per_source > 0 && per_account_source > 0);
        Self {
            table: Arc::new(Mutex::new(AttemptTable::new(window, ATTEMPT_SETS))),
            key_secret: random_key(),
            per_source,
            per_account_source,
        }
    }

    /// `account` is the name in the one spelling that stands for the account,
    /// and `device` the id from a cookie that was signed for it.
    pub fn admit(
        &self,
        address: IpAddr,
        account: &str,
        device: Option<&DeviceId>,
    ) -> LoginAdmission {
        let now = Instant::now();
        let source = Network::source(address);
        if let Some(device) = device {
            let own = [
                (Budget::DeviceNetwork(account, source), self.per_source),
                (Budget::Device(device), self.per_account_source),
            ]
            .map(|(budget, limit)| (self.key(budget), limit));
            return if lock_table(&self.table).count_all(&own, now) {
                LoginAdmission::Allowed(self.attempt(Vec::new()))
            } else {
                LoginAdmission::Refused
            };
        }

        let own = [
            (Budget::Network(source), self.per_source),
            (
                Budget::AccountNetwork(account, source),
                self.per_account_source,
            ),
        ]
        .map(|(budget, limit)| (self.key(budget), limit));
        let mut shared = vec![(
            self.key(Budget::Account(account)),
            self.per_account_source
                .saturating_mul(ACCOUNT_SOURCE_FANOUT),
        )];
        for (address, prefix, factor) in wider_networks(source.address) {
            let network = Network { address, prefix };
            shared.extend([
                (
                    self.key(Budget::Network(network)),
                    self.per_source.saturating_mul(factor),
                ),
                (
                    self.key(Budget::AccountNetwork(account, network)),
                    self.per_account_source.saturating_mul(factor),
                ),
            ]);
        }

        let mut table = lock_table(&self.table);
        if !table.count_all(&own, now) {
            return LoginAdmission::Refused;
        }
        if shared
            .iter()
            .any(|(key, limit)| table.attempts(key, now) >= *limit)
        {
            return LoginAdmission::KnownSourceOnly(self.attempt(Vec::new()));
        }
        let shared = shared
            .into_iter()
            .map(|(key, _)| (key, table.count(key, now).started_at))
            .collect();
        LoginAdmission::Allowed(self.attempt(shared))
    }

    fn attempt(&self, shared: Vec<(AttemptKey, Instant)>) -> LoginAttempt {
        LoginAttempt {
            table: Arc::clone(&self.table),
            shared,
        }
    }

    fn key(&self, budget: Budget<'_>) -> AttemptKey {
        fn add_network(hash: &mut Sha256, network: Network) {
            let address = match network.address {
                IpAddr::V4(address) => address.to_ipv6_mapped(),
                IpAddr::V6(address) => address,
            };
            hash.update([network.prefix]);
            hash.update(address.octets());
        }

        // The kind decides which fixed-size fields follow, and a name is
        // always last, so no two budgets hash the same bytes.
        let mut hash = Sha256::new_with_prefix(self.key_secret);
        match budget {
            Budget::Network(network) => {
                hash.update([0]);
                add_network(&mut hash, network);
            }
            Budget::AccountNetwork(account, network) => {
                hash.update([1]);
                add_network(&mut hash, network);
                hash.update(account);
            }
            Budget::Account(account) => {
                hash.update([2]);
                hash.update(account);
            }
            Budget::Device(device) => {
                hash.update([3]);
                hash.update(device);
            }
            Budget::DeviceNetwork(account, network) => {
                hash.update([4]);
                add_network(&mut hash, network);
                hash.update(account);
            }
        }
        *hash
            .finalize()
            .first_chunk()
            .expect("a SHA-256 digest is longer than a key")
    }
}

/// Uses counted by name within one window, for limits that need nothing more.
/// Like the login limiter it keeps keyed hashes in a fixed amount of memory.
#[derive(Clone)]
pub struct UseCounter {
    table: Arc<Mutex<AttemptTable>>,
    key_secret: [u8; 32],
}

/// How often a name was used in its running window, and how much of that is left.
#[derive(Clone, Copy, Debug)]
pub struct Uses {
    pub count: u32,
    pub started_at: Instant,
    pub window_left: Duration,
}

impl UseCounter {
    /// Room for 65,536 names at once.
    pub fn new(window: Duration) -> Self {
        Self::with_sets(window, ATTEMPT_SETS)
    }

    /// Room for 8,192 names at once, for those of signed-in people.
    pub fn small(window: Duration) -> Self {
        Self::with_sets(window, ATTEMPT_SETS / 8)
    }

    fn with_sets(window: Duration, sets: usize) -> Self {
        assert!(!window.is_zero());
        Self {
            table: Arc::new(Mutex::new(AttemptTable::new(window, sets))),
            key_secret: random_key(),
        }
    }

    /// Counts one more use. `kind` keeps names of different things apart.
    pub fn count(&self, kind: u8, name: &[u8]) -> Uses {
        let now = Instant::now();
        let mut table = lock_table(&self.table);
        let counter = table.count(self.key(kind, name), now);
        Uses {
            count: counter.attempts,
            started_at: counter.started_at,
            window_left: table
                .window
                .saturating_sub(now.duration_since(counter.started_at)),
        }
    }

    /// Takes back one use counted in the window that began at `started_at`.
    pub fn give_back(&self, kind: u8, name: &[u8], started_at: Instant) {
        lock_table(&self.table).give_back(&self.key(kind, name), started_at);
    }

    pub fn is_known(&self, kind: u8, name: &[u8]) -> bool {
        lock_table(&self.table).attempts(&self.key(kind, name), Instant::now()) > 0
    }

    pub fn forget(&self, kind: u8, name: &[u8]) {
        lock_table(&self.table).forget(&self.key(kind, name));
    }

    fn key(&self, kind: u8, name: &[u8]) -> AttemptKey {
        let mut hash = Sha256::new_with_prefix(self.key_secret);
        hash.update([kind]);
        hash.update(name);
        *hash
            .finalize()
            .first_chunk()
            .expect("a SHA-256 digest is longer than a key")
    }
}

fn random_key() -> [u8; 32] {
    let mut key = [0_u8; 32];
    getrandom::fill(&mut key).expect("the operating system provides random bytes");
    key
}

/// One IPv6 customer normally holds a whole /64, so every address in it shares
/// a budget. Otherwise rotating through the prefix would reset each limit.
pub(crate) fn rate_limit_address(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V6(address) => ipv6_network(address, 64).into(),
        address => address,
    }
}

/// The wider IPv6 networks an address is in, and how many times the budget of
/// a single /64 each gets.
pub(crate) fn wider_networks(address: IpAddr) -> impl Iterator<Item = (IpAddr, u8, u32)> {
    let address = match address.to_canonical() {
        IpAddr::V6(address) => Some(address),
        IpAddr::V4(_) => None,
    };
    WIDER_IPV6_NETWORKS
        .into_iter()
        .filter_map(move |(prefix, factor)| {
            Some((ipv6_network(address?, prefix).into(), prefix, factor))
        })
}

/// One IPv4 address, or the widest IPv6 network one customer normally gets.
pub(crate) fn widest_network(address: IpAddr) -> IpAddr {
    wider_networks(address)
        .last()
        .map_or_else(|| address.to_canonical(), |(network, _, _)| network)
}

fn ipv6_network(address: Ipv6Addr, prefix: u8) -> Ipv6Addr {
    Ipv6Addr::from_bits(address.to_bits() & (u128::MAX << (128 - u32::from(prefix))))
}

type AttemptKey = [u8; 16];

#[derive(Clone, Copy)]
struct AttemptWindow {
    key: AttemptKey,
    started_at: Instant,
    attempts: u32,
}

const ATTEMPT_SETS: usize = 8_192;
const ATTEMPT_SET_SLOTS: usize = 8;

/// Attempt counters in a fixed amount of memory (2.6 MB with `ATTEMPT_SETS`),
/// however many names and addresses are tried.
///
/// A counter can only sit in one set of eight slots, which its secret hash
/// picks. No attempt looks at more than those, and a window that has ended is
/// overwritten in place, so nothing is ever swept. When all eight are running,
/// the counter with the fewest attempts gives way. To reset one that has
/// reached `n`, somebody has to bring its seven neighbors to `n` within the
/// window, and since nobody can tell which those are, practically the whole
/// table: 65,536 times `n` admitted attempts to win back `n`. A full table
/// forgets the newest names first and never refuses a sign-in because of it.
struct AttemptTable {
    slots: Box<[Option<AttemptWindow>]>,
    window: Duration,
}

impl AttemptTable {
    fn new(window: Duration, sets: usize) -> Self {
        assert!(sets.is_power_of_two() && sets <= ATTEMPT_SETS);
        Self {
            slots: vec![None; sets * ATTEMPT_SET_SLOTS].into_boxed_slice(),
            window,
        }
    }

    fn set(&mut self, key: &AttemptKey) -> &mut [Option<AttemptWindow>] {
        let sets = self.slots.len() / ATTEMPT_SET_SLOTS;
        let set = usize::from(u16::from_le_bytes([key[0], key[1]])) % sets;
        &mut self.slots[set * ATTEMPT_SET_SLOTS..][..ATTEMPT_SET_SLOTS]
    }

    /// The attempts counted in the running window of `key`.
    fn attempts(&mut self, key: &AttemptKey, now: Instant) -> u32 {
        let window = self.window;
        self.set(key)
            .iter()
            .flatten()
            .find(|counter| counter.key == *key && counter.is_running(now, window))
            .map_or(0, |counter| counter.attempts)
    }

    fn count(&mut self, key: AttemptKey, now: Instant) -> AttemptWindow {
        let window = self.window;
        let running =
            |slot: &Option<AttemptWindow>| slot.filter(|counter| counter.is_running(now, window));
        let set = self.set(&key);
        let index = set
            .iter()
            .position(|slot| running(slot).is_some_and(|counter| counter.key == key))
            .or_else(|| {
                // `None`, a free slot, orders before every running counter.
                (0..set.len()).min_by_key(|index| {
                    running(&set[*index]).map(|counter| (counter.attempts, counter.started_at))
                })
            })
            .expect("a set has slots");
        let mut counter = running(&set[index])
            .filter(|counter| counter.key == key)
            .unwrap_or(AttemptWindow {
                key,
                started_at: now,
                attempts: 0,
            });
        counter.attempts = counter.attempts.saturating_add(1);
        set[index] = Some(counter);
        counter
    }

    fn forget(&mut self, key: &AttemptKey) {
        for slot in self.set(key) {
            if slot.is_some_and(|counter| counter.key == *key) {
                *slot = None;
            }
        }
    }

    /// Counts the attempt under each key in turn, up to the first one whose
    /// limit it exceeds.
    fn count_all(&mut self, budgets: &[(AttemptKey, u32)], now: Instant) -> bool {
        budgets
            .iter()
            .all(|(key, limit)| self.count(*key, now).attempts <= *limit)
    }

    /// Undoes one count in the window that began at `started_at`. A later
    /// window never saw the attempt.
    fn give_back(&mut self, key: &AttemptKey, started_at: Instant) {
        if let Some(counter) = self
            .set(key)
            .iter_mut()
            .flatten()
            .find(|counter| counter.key == *key && counter.started_at == started_at)
        {
            counter.attempts = counter.attempts.saturating_sub(1);
        }
    }
}

impl AttemptWindow {
    fn is_running(&self, now: Instant, window: Duration) -> bool {
        now.duration_since(self.started_at) < window
    }
}

fn lock_table(table: &Mutex<AttemptTable>) -> MutexGuard<'_, AttemptTable> {
    table
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use super::{
        ATTEMPT_SET_SLOTS, ATTEMPT_SETS, AttemptTable, DeviceId, LoginAdmission, LoginAttempt,
        LoginRateLimiter, PasswordError, PasswordService, RAW_PASSWORD_PLACES,
        RAW_PASSWORD_REFUSAL_TIME, lock_names, lock_table, rate_limit_address,
    };

    const WINDOW: Duration = Duration::from_secs(60);

    /// Whether a stranger may make this attempt, which then ends with a wrong
    /// password.
    fn guess(limiter: &LoginRateLimiter, address: IpAddr, account: &str) -> bool {
        matches!(
            limiter.admit(address, account, None),
            LoginAdmission::Allowed(_)
        )
    }

    fn guess_from_device(
        limiter: &LoginRateLimiter,
        address: IpAddr,
        account: &str,
        device: &DeviceId,
    ) -> bool {
        matches!(
            limiter.admit(address, account, Some(device)),
            LoginAdmission::Allowed(_)
        )
    }

    fn allowed(limiter: &LoginRateLimiter, address: IpAddr, account: &str) -> LoginAttempt {
        match limiter.admit(address, account, None) {
            LoginAdmission::Allowed(attempt) => attempt,
            _ => panic!("the attempt should be allowed"),
        }
    }

    fn ipv4(index: u32) -> IpAddr {
        Ipv4Addr::from_bits(0xcb00_7100 + index).into()
    }

    fn ipv6(network: [u16; 4]) -> IpAddr {
        let [a, b, c, d] = network;
        Ipv6Addr::new(a, b, c, d, 0, 0, 0, 1).into()
    }

    #[test]
    fn uses_are_counted_by_kind_and_name_until_the_window_ends() {
        let uses = super::UseCounter::small(Duration::from_millis(80));
        let first = uses.count(0, b"one");
        assert_eq!(first.count, 1);
        assert!(first.window_left <= Duration::from_millis(80));
        assert_eq!(uses.count(0, b"one").count, 2);
        assert_eq!(uses.count(1, b"one").count, 1);
        assert_eq!(uses.count(0, b"two").count, 1);
        assert!(uses.is_known(0, b"one") && !uses.is_known(0, b"three"));

        uses.give_back(0, b"one", first.started_at);
        assert_eq!(uses.count(0, b"one").count, 2);
        uses.forget(0, b"one");
        assert!(!uses.is_known(0, b"one"));
        assert_eq!(uses.count(0, b"one").count, 1);

        std::thread::sleep(Duration::from_millis(100));
        assert!(!uses.is_known(0, b"two"));
        // What an ended window counted cannot be taken from the next one.
        let next = uses.count(0, b"one");
        assert_eq!(next.count, 1);
        uses.give_back(0, b"one", first.started_at);
        assert_eq!(uses.count(0, b"one").count, 2);
    }

    #[actix_web::test]
    async fn password_service_verifies_postgres_bcrypt_and_rejects_missing_users() {
        let service = PasswordService::new(2, 4).expect("password service should initialize");
        let postgres_compatible = bcrypt::hash_with_result("correct horse", 6)
            .expect("test hash should be generated")
            .format_for_version(bcrypt::Version::TwoA);

        assert!(
            service
                .verify_candidate("correct horse", Some(&postgres_compatible))
                .await
                .expect("stored hash should verify")
        );
        assert!(
            !service
                .verify_candidate("wrong", Some(&postgres_compatible))
                .await
                .expect("wrong password should be a normal mismatch")
        );
        assert!(
            !service
                .verify_candidate("anything", None)
                .await
                .expect("missing users should use the dummy hash")
        );
    }

    #[actix_web::test]
    async fn password_queue_rejects_work_beyond_its_bound() {
        let service = PasswordService::new(1, 1).expect("password service should initialize");
        let _held = Arc::clone(&service.admission)
            .acquire_owned()
            .await
            .expect("test should hold the only queue slot");

        assert!(matches!(
            service.hash("password").await,
            Err(PasswordError::Busy)
        ));
    }

    #[actix_web::test]
    async fn legacy_passwords_use_a_stronger_work_factor_than_credentials() {
        let service = PasswordService::new(2, 4).expect("password service should initialize");
        let legacy = service
            .hash_legacy_password("correct horse battery")
            .await
            .expect("legacy password should hash");
        let credential = service
            .hash("client-derived-credential")
            .await
            .expect("credential should hash");

        assert!(legacy.starts_with("$2b$12$"));
        assert!(credential.starts_with("$2b$06$"));
        assert!(
            service
                .verify_candidate("correct horse battery", Some(&legacy))
                .await
                .expect("legacy hash should verify")
        );
    }

    #[actix_web::test]
    async fn refused_raw_passwords_take_the_same_time_with_and_without_a_hash() {
        let hash = bcrypt::hash("old password", 4).unwrap();
        for stored_hash in [Some(hash.as_str()), None] {
            let service = PasswordService::new(1, 1).unwrap();
            let started = Instant::now();
            let attempts = futures_util::future::join_all((0..4).map(|_| async {
                let answer = service
                    .verify_raw_password("ann", "wrong", stored_hash)
                    .await;
                (answer, started.elapsed())
            }))
            .await;
            // One name gets as many attempts at once as can be checked in time.
            for (index, (answer, elapsed)) in attempts.into_iter().enumerate() {
                if index < 2 {
                    assert!(!answer.unwrap());
                    assert!(elapsed >= RAW_PASSWORD_REFUSAL_TIME, "{elapsed:?}");
                } else {
                    assert!(matches!(answer, Err(PasswordError::Busy)));
                }
            }
            assert!(lock_names(&service.raw_places.names).is_empty());
        }
    }

    #[actix_web::test]
    async fn refused_raw_passwords_do_not_make_others_wait() {
        let hash = bcrypt::hash("old password", 4).unwrap();
        let service = PasswordService::new(1, 1).unwrap();
        let places = || lock_names(&service.raw_places.names).len();
        let started = Instant::now();
        let strangers = futures_util::future::join_all((0..RAW_PASSWORD_PLACES - 1).map(|index| {
            let service = service.clone();
            async move {
                let name = format!("nobody-{index}");
                service.verify_raw_password(&name, "wrong", None).await
            }
        }));
        let others = async {
            while places() < RAW_PASSWORD_PLACES - 1 {
                tokio::task::yield_now().await;
            }
            // The right raw password is answered before any of them.
            let verified = service.verify_raw_password("ann", "old password", Some(&hash));
            assert!(verified.await.unwrap());
            assert_eq!(places(), RAW_PASSWORD_PLACES - 1);
        };
        let (refused, ()) = futures_util::future::join(strangers, others).await;
        assert!(refused.into_iter().all(|answer| !answer.unwrap()));
        // All of them waited side by side.
        assert!(started.elapsed() < RAW_PASSWORD_REFUSAL_TIME * 20);
        assert_eq!(places(), 0);
    }

    #[actix_web::test]
    async fn a_client_that_leaves_does_not_free_its_place_early() {
        let service = PasswordService::new(1, 1).unwrap();
        for _ in 0..2 {
            let left = tokio::time::timeout(
                Duration::from_millis(5),
                service.verify_raw_password("ann", "wrong", None),
            );
            assert!(left.await.is_err());
        }
        assert!(matches!(
            service.verify_raw_password("ann", "wrong", None).await,
            Err(PasswordError::Busy)
        ));
        assert!(
            !service
                .verify_raw_password("bob", "wrong", None)
                .await
                .unwrap()
        );
        assert!(
            !service
                .verify_raw_password("ann", "wrong", None)
                .await
                .unwrap()
        );
        // Credentials do not wait for any of them.
        let _workers = service.raw_workers.acquire().await.unwrap();
        assert!(!service.verify_candidate("wrong", None).await.unwrap());
    }

    #[test]
    fn login_limits_apply_per_address_and_per_account() {
        let limiter = LoginRateLimiter::new(WINDOW, 3, 2);

        assert!(guess(&limiter, ipv4(1), "alice"));
        assert!(guess(&limiter, ipv4(1), "alice"));
        assert!(!guess(&limiter, ipv4(1), "alice"));
        // The refused attempt still spent the address budget.
        assert!(!guess(&limiter, ipv4(1), "bob"));
    }

    #[test]
    fn a_source_spends_its_own_budgets_on_successful_attempts_too() {
        let limiter = LoginRateLimiter::new(WINDOW, 1_000, 2);

        allowed(&limiter, ipv4(1), "alice").give_back();
        allowed(&limiter, ipv4(1), "alice").give_back();
        assert!(matches!(
            limiter.admit(ipv4(1), "alice", None),
            LoginAdmission::Refused
        ));
    }

    #[test]
    fn one_client_cannot_lock_an_account_for_everyone_else() {
        let limiter = LoginRateLimiter::new(WINDOW, 1_000, 2);

        for _ in 0..500 {
            guess(&limiter, ipv4(7), "alice");
        }
        assert!(!guess(&limiter, ipv4(7), "alice"));
        assert!(guess(&limiter, ipv4(4), "alice"));
        assert!(guess(&limiter, ipv4(4), "alice"));
        assert!(!guess(&limiter, ipv4(4), "alice"));
    }

    #[test]
    fn an_account_admits_only_known_sources_past_its_shared_ceiling() {
        let limiter = LoginRateLimiter::new(WINDOW, 1_000, 2);

        for index in 0..10 {
            assert!(guess(&limiter, ipv4(index), "alice"));
            assert!(guess(&limiter, ipv4(index), "alice"));
        }
        // The caller decides about a source with budget of its own left.
        for _ in 0..2 {
            assert!(matches!(
                limiter.admit(ipv4(10), "alice", None),
                LoginAdmission::KnownSourceOnly(_)
            ));
        }
        assert!(matches!(
            limiter.admit(ipv4(10), "alice", None),
            LoginAdmission::Refused
        ));
        assert!(guess(&limiter, ipv4(11), "bob"));
    }

    #[test]
    fn only_wrong_passwords_use_up_the_shared_ceiling() {
        let limiter = LoginRateLimiter::new(WINDOW, 1_000, 2);

        for index in 0..100 {
            allowed(&limiter, ipv4(index), "alice").give_back();
        }
        for index in 100..110 {
            assert!(guess(&limiter, ipv4(index), "alice"));
            assert!(guess(&limiter, ipv4(index), "alice"));
        }
        assert!(!guess(&limiter, ipv4(110), "alice"));
    }

    #[test]
    fn attempts_in_parallel_cannot_pass_the_shared_ceiling_together() {
        let limiter = LoginRateLimiter::new(WINDOW, 1_000, 2);
        let mut pending = Vec::new();

        for index in 0..10 {
            pending.push(allowed(&limiter, ipv4(index), "alice"));
            pending.push(allowed(&limiter, ipv4(index), "alice"));
        }
        assert!(!guess(&limiter, ipv4(10), "alice"));
        pending.pop().unwrap().give_back();
        assert!(guess(&limiter, ipv4(11), "alice"));
        assert!(!guess(&limiter, ipv4(12), "alice"));
    }

    #[test]
    fn a_result_from_an_earlier_window_leaves_the_running_one_alone() {
        let started = Instant::now();
        let later = started + WINDOW;
        let mut table = AttemptTable::new(WINDOW, ATTEMPT_SETS);
        let key = [7; 16];

        let earlier = table.count(key, started).started_at;
        assert_eq!(table.attempts(&key, later - Duration::from_millis(1)), 1);
        assert_eq!(table.attempts(&key, later), 0);
        table.count(key, later);
        table.give_back(&key, earlier);
        assert_eq!(table.attempts(&key, later), 1);
        table.give_back(&key, later);
        assert_eq!(table.attempts(&key, later), 0);
    }

    #[test]
    fn a_known_device_keeps_its_own_allowance_whatever_strangers_do() {
        let limiter = LoginRateLimiter::new(WINDOW, 40, 2);
        let (device, other_device) = ([1; 16], [2; 16]);

        // Strangers use up the account and even the owner's own address.
        for index in 0..20 {
            for _ in 0..40 {
                guess(&limiter, ipv4(index), "alice");
            }
        }
        assert!(!guess(&limiter, ipv4(0), "alice"));
        assert!(!guess(&limiter, ipv4(0), "bob"));

        for device in [&device, &other_device] {
            assert!(guess_from_device(&limiter, ipv4(0), "alice", device));
            assert!(guess_from_device(&limiter, ipv4(0), "alice", device));
            assert!(matches!(
                limiter.admit(ipv4(0), "alice", Some(device)),
                LoginAdmission::Refused
            ));
            // Another address does not renew the allowance.
            assert!(!guess_from_device(&limiter, ipv4(30), "alice", device));
        }
    }

    #[test]
    fn many_devices_of_one_account_share_a_budget_per_address() {
        let limiter = LoginRateLimiter::new(WINDOW, 5, 2);
        let admitted = (0..20)
            .filter(|index| guess_from_device(&limiter, ipv4(1), "alice", &[*index; 16]))
            .count();

        assert_eq!(admitted, 5);
        assert!(guess_from_device(&limiter, ipv4(1), "bob", &[30; 16]));
    }

    #[test]
    fn ipv6_clients_share_a_budget_across_their_prefix() {
        let limiter = LoginRateLimiter::new(WINDOW, 2, 2);
        let within_prefix =
            |host: u16| IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 2, 0, 0, 0, host));

        assert!(guess(&limiter, within_prefix(1), "alice"));
        assert!(guess(&limiter, within_prefix(2), "bob"));
        assert!(!guess(&limiter, within_prefix(3), "carol"));
        assert!(guess(&limiter, ipv6([0x2001, 0xdb8, 1, 3]), "carol"));
        // An IPv4 client reported in mapped form keeps its own exact address.
        assert_eq!(
            rate_limit_address("::ffff:198.51.100.4".parse().unwrap()),
            IpAddr::V4(Ipv4Addr::new(198, 51, 100, 4))
        );
    }

    #[test]
    fn one_ipv6_allocation_cannot_fill_the_ceiling_of_an_account() {
        let limiter = LoginRateLimiter::new(WINDOW, 1_000, 10);
        let guesses = |networks: &mut dyn Iterator<Item = [u16; 4]>| {
            networks
                .flat_map(|network| [network; 10])
                .filter(|network| guess(&limiter, ipv6(*network), "alice"))
                .count()
        };

        // 256 networks of one /56, then the rest of its /48.
        assert_eq!(
            guesses(&mut (0..256).map(|low| [0x2001, 0xdb8, 1, low])),
            20
        );
        assert_eq!(
            guesses(&mut (256..2_048).map(|low| [0x2001, 0xdb8, 1, low])),
            20
        );
        assert!(guess(&limiter, ipv6([0x2001, 0xdb8, 2, 0]), "alice"));
        assert!(guess(&limiter, ipv4(1), "alice"));
        // Somebody in the same /48 who signed in before is still let through.
        assert!(matches!(
            limiter.admit(ipv6([0x2001, 0xdb8, 1, 0xffff]), "alice", None),
            LoginAdmission::KnownSourceOnly(_)
        ));
    }

    #[test]
    fn wider_ipv6_networks_also_bound_attempts_across_accounts() {
        let limiter = LoginRateLimiter::new(WINDOW, 6, 5);
        let admitted = (0..1_024_u16)
            .filter(|index| {
                guess(
                    &limiter,
                    ipv6([0x2001, 0xdb8, 1, *index]),
                    &format!("user-{index}"),
                )
            })
            .count();

        assert_eq!(admitted, 24);
    }

    #[test]
    fn refused_attempts_do_not_use_up_the_budgets_of_neighbors() {
        let limiter = LoginRateLimiter::new(WINDOW, 60, 10);

        for _ in 0..5_000 {
            guess(&limiter, ipv6([0x2001, 0xdb8, 1, 1]), "alice");
        }
        for _ in 0..10 {
            assert!(guess(&limiter, ipv6([0x2001, 0xdb8, 1, 2]), "alice"));
        }
    }

    #[test]
    fn a_flood_of_names_neither_grows_the_table_nor_resets_a_counter() {
        let limiter = LoginRateLimiter::new(WINDOW, 1_000_000, 10);
        for index in 0..10 {
            for _ in 0..10 {
                assert!(guess(&limiter, ipv4(index), "alice"));
            }
        }
        for index in 0..100_000 {
            guess(&limiter, ipv4(1_000 + index), &format!("filler-{index}"));
        }

        assert_eq!(
            lock_table(&limiter.table).slots.len(),
            ATTEMPT_SETS * ATTEMPT_SET_SLOTS
        );
        assert!(!guess(&limiter, ipv4(500), "alice"));
        assert!(!guess(&limiter, ipv4(0), "alice"));
        // A full table still admits people it has not seen.
        assert!(guess(&limiter, ipv4(600), "bob"));
    }

    #[test]
    fn a_full_set_gives_up_its_smallest_counter() {
        let now = Instant::now();
        let mut table = AttemptTable::new(WINDOW, ATTEMPT_SETS);
        let key = |index: u8| {
            let mut key = [0; 16];
            key[15] = index;
            key
        };
        for index in 0..8 {
            for _ in 0..=index {
                table.count(key(index), now);
            }
        }

        table.count(key(8), now);
        assert_eq!(table.attempts(&key(0), now), 0);
        assert_eq!(table.attempts(&key(8), now), 1);
        for index in 1..8 {
            assert_eq!(table.attempts(&key(index), now), u32::from(index) + 1);
        }
        // A window that has ended makes room before any running one does.
        let later = now + WINDOW;
        table.count(key(9), later);
        table.count(key(10), later);
        assert_eq!(table.attempts(&key(9), later), 1);
        assert_eq!(table.attempts(&key(10), later), 1);
    }
}
