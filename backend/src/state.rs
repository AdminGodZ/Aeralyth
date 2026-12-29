use std::collections::HashMap;
use std::error::Error as StdError;
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use actix_web::http::{StatusCode, header::RETRY_AFTER};
use actix_web::{HttpRequest, HttpResponse, ResponseError};
use bytes::Bytes;
use tokio::sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};

use crate::config::Config;
use crate::db::{Database, DatabasePoolMonitor};
use crate::observability::Metrics;
use crate::passwords::{LoginRateLimiter, PasswordService};
use crate::storage::Storage;

/// How long a change that has arrived waits for one of the shared places. A
/// short wait costs the client less than sending the whole request again.
const UPLOAD_CONTROL_WAIT: Duration = Duration::from_secs(2);
const UPLOAD_CONTROL_WAITING_PER_PLACE: usize = 16;
const UPLOAD_CONTROL_WAITING_PER_USER_PLACE: usize = 4;

const BODY_UNIT_BYTES: usize = 16 * 1024;
const BODIES_IN_MEMORY: usize = 4_096;
const BODIES_IN_MEMORY_PER_USER: usize = 64;
// The largest publication, and what one user needs for it next to a full set
// of inline upload batches.
const BODY_BYTES_PER_PLACE: usize = 64 * 1024 * 1024;
const BODY_BYTES_PER_USER: usize = 96 * 1024 * 1024;

pub struct AppState {
    pub config: Config,
    pub db: Database,
    pub database_pools: DatabasePoolMonitor,
    pub database_readiness: ReadinessCache,
    pub metrics: Metrics,
    pub passwords: PasswordService,
    pub login_rate_limiter: LoginRateLimiter,
    /// See [`crate::credentials::SIGN_IN_VERSION`].
    pub sign_in_version: i16,
    pub visitors: crate::visitors::VisitorBudget,
    pub accounts: crate::accounts::AccountLimits,
    pub session_use: crate::accounts::SessionUse,
    pub storage: Storage,
    pub bucket_usage: crate::bucket_usage::BucketUsageCache,
    pub realtime: crate::realtime::RealtimeHub,
    pub upload_control_limiter: MutationLimiter,
    pub upload_control_waiting: MutationLimiter,
    pub body_memory: BodyMemory,
    pub inline_windows: MutationLimiter,
    pub recursive_operation_limiter: QueuedMutationLimiter,
    pub interactive_operation_limiter: QueuedMutationLimiter,
    /// Share links are open to anyone, so their visitors never wait in the two
    /// queues above, which signed-in people need.
    pub link_operation_limiter: QueuedMutationLimiter,
    pub unproven_links: MutationLimiter,
    pub proven_links: crate::passwords::UseCounter,
    pub storage_operations: AsyncOperationService,
    // Signing is bounded separately so provider latency cannot starve it.
    pub url_signing: AsyncOperationService,
    pub vault_validation: VaultValidationService,
    pub interactive_validation: VaultValidationService,
    pub link_validation: VaultValidationService,
}

#[derive(Clone)]
pub struct ReadinessCache {
    ttl: Duration,
    state: Arc<AsyncMutex<CachedReadiness>>,
}

#[derive(Default)]
struct CachedReadiness {
    checked_at: Option<Instant>,
    ready: bool,
}

impl ReadinessCache {
    pub fn new(ttl: Duration) -> Self {
        assert!(!ttl.is_zero());
        Self {
            ttl,
            state: Arc::new(AsyncMutex::new(CachedReadiness::default())),
        }
    }

    pub async fn get_or_check<Check, CheckFuture>(&self, check: Check) -> bool
    where
        Check: FnOnce() -> CheckFuture,
        CheckFuture: Future<Output = bool>,
    {
        let mut state = self.state.lock().await;
        if state
            .checked_at
            .is_some_and(|checked_at| checked_at.elapsed() < self.ttl)
        {
            return state.ready;
        }

        let ready = check().await;
        state.checked_at = Some(Instant::now());
        state.ready = ready;
        ready
    }
}

#[derive(Clone)]
pub struct MutationLimiter {
    global: Arc<Semaphore>,
    users: Arc<Mutex<HashMap<String, Weak<Semaphore>>>>,
    per_user: usize,
}

pub struct MutationPermit {
    _user: OwnedSemaphorePermit,
    _global: OwnedSemaphorePermit,
}

/// Bounds what request bodies take in memory while they arrive and until they
/// are used. A body counts with what has arrived of it, not with what it
/// announced, so a slow sender holds little. Its first unit comes with its own
/// place: a small request never competes with large ones for the shared bytes.
#[derive(Clone)]
pub struct BodyMemory {
    bodies: MutationLimiter,
    units: MutationLimiter,
}

pub struct HeldBody {
    memory: BodyMemory,
    user_id: String,
    _body: MutationPermit,
    units: Vec<MutationPermit>,
}

struct HeldBytes {
    bytes: Bytes,
    _held: HeldBody,
}

impl AsRef<[u8]> for HeldBytes {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

#[derive(Clone)]
pub struct QueuedMutationLimiter {
    limiter: MutationLimiter,
    admission: MutationLimiter,
}

/// How long a share link counts as real after it opened something.
pub const PROVEN_LINK_WINDOW: Duration = Duration::from_secs(600);

pub struct LinkPermit {
    _permit: QueuedMutationPermit,
    _unproven: Option<MutationPermit>,
}

pub struct QueuedMutationPermit {
    _admission: MutationPermit,
    _worker: MutationPermit,
    waited: bool,
}

impl QueuedMutationPermit {
    /// True when admission released the request connection to wait for a
    /// worker. Only then can the session have changed since it was loaded.
    pub fn waited(&self) -> bool {
        self.waited
    }
}

#[derive(Clone)]
pub struct VaultValidationService {
    limiter: MutationLimiter,
    admission: MutationLimiter,
    observation: Option<(Metrics, &'static str)>,
    priority: Option<(Arc<PriorityCpuAdmission>, bool)>,
}

// When the deployment has one CPU worker, keep one aggregate worker but reserve
// interactive queue entries and prefer at most four interactive jobs before a waiting bulk job.
#[derive(Default)]
struct PriorityCpuState {
    active: bool,
    interactive_waiters: usize,
    bulk_waiters: usize,
    interactive_streak: usize,
}
struct PriorityCpuAdmission {
    state: Mutex<PriorityCpuState>,
    changed: tokio::sync::watch::Sender<u64>,
}
struct PriorityCpuWaiter {
    admission: Arc<PriorityCpuAdmission>,
    interactive: bool,
    waiting: bool,
}
struct PriorityCpuPermit(Arc<PriorityCpuAdmission>);

impl PriorityCpuAdmission {
    fn new() -> Arc<Self> {
        let (changed, _) = tokio::sync::watch::channel(0);
        Arc::new(Self {
            state: Mutex::new(PriorityCpuState::default()),
            changed,
        })
    }
    fn notify(&self) {
        self.changed
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }
    async fn acquire(self: &Arc<Self>, interactive: bool) -> PriorityCpuPermit {
        let mut changed = self.changed.subscribe();
        let mut waiter = PriorityCpuWaiter {
            admission: self.clone(),
            interactive,
            waiting: true,
        };
        {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            if interactive {
                state.interactive_waiters += 1;
            } else {
                state.bulk_waiters += 1;
            }
        }
        loop {
            {
                let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
                let turn = if interactive {
                    state.bulk_waiters == 0 || state.interactive_streak < 4
                } else {
                    state.interactive_waiters == 0 || state.interactive_streak >= 4
                };
                if !state.active && turn {
                    state.active = true;
                    if interactive {
                        state.interactive_waiters -= 1;
                        state.interactive_streak =
                            state.interactive_streak.saturating_add(1).min(4);
                    } else {
                        state.bulk_waiters -= 1;
                        state.interactive_streak = 0;
                    }
                    waiter.waiting = false;
                    return PriorityCpuPermit(self.clone());
                }
            }
            changed
                .changed()
                .await
                .expect("CPU admission lives while waiters exist");
        }
    }
}
impl Drop for PriorityCpuWaiter {
    fn drop(&mut self) {
        if self.waiting {
            {
                let mut state = self
                    .admission
                    .state
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                if self.interactive {
                    state.interactive_waiters -= 1;
                } else {
                    state.bulk_waiters -= 1;
                }
            }
            self.admission.notify();
        }
    }
}
impl Drop for PriorityCpuPermit {
    fn drop(&mut self) {
        self.0
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .active = false;
        self.0.notify();
    }
}

#[derive(Clone)]
pub struct AsyncOperationService {
    limiter: MutationLimiter,
    admission: MutationLimiter,
}

#[derive(Debug)]
pub struct LoadShedError {
    status: StatusCode,
    message: &'static str,
    retry_after: &'static str,
}

impl LoadShedError {
    pub fn too_many_requests(message: &'static str) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            message,
            retry_after: "1",
        }
    }

    /// For password attempts, which are counted by the minute.
    pub fn too_many_attempts(message: &'static str) -> Self {
        Self {
            retry_after: "60",
            ..Self::too_many_requests(message)
        }
    }

    pub fn service_unavailable(message: &'static str) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            message,
            retry_after: "1",
        }
    }
}

impl fmt::Display for LoadShedError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

impl StdError for LoadShedError {}

impl ResponseError for LoadShedError {
    fn status_code(&self) -> StatusCode {
        self.status
    }

    fn error_response(&self) -> HttpResponse {
        HttpResponse::build(self.status)
            .insert_header((RETRY_AFTER, self.retry_after))
            .body(self.message)
    }
}

#[derive(Debug)]
pub enum VaultValidationError {
    Busy,
    Worker(tokio::task::JoinError),
}

impl fmt::Display for VaultValidationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy => formatter.write_str("vault validation queue is full"),
            Self::Worker(error) => write!(formatter, "vault validation worker failed: {error}"),
        }
    }
}

impl StdError for VaultValidationError {}

impl VaultValidationService {
    pub fn new(
        worker_count: usize,
        per_user: usize,
        queue_capacity: usize,
        per_user_queue_capacity: usize,
    ) -> Self {
        assert!(
            worker_count > 0
                && per_user > 0
                && queue_capacity >= worker_count
                && per_user_queue_capacity >= per_user
                && per_user_queue_capacity <= queue_capacity
        );
        Self {
            limiter: MutationLimiter::new(worker_count, per_user.min(worker_count)),
            admission: MutationLimiter::new(queue_capacity, per_user_queue_capacity),
            observation: None,
            priority: None,
        }
    }

    pub fn partition(
        workers: usize,
        per_user: usize,
        queue: usize,
        per_user_queue: usize,
    ) -> (Self, Self) {
        if workers == 1 && queue >= 2 {
            let interactive_queue = queue.div_ceil(2);
            let bulk_queue = queue - interactive_queue;
            let priority = PriorityCpuAdmission::new();
            let mut interactive = Self::new(
                1,
                1,
                interactive_queue,
                per_user_queue.min(interactive_queue),
            );
            let mut bulk = Self::new(1, 1, bulk_queue, per_user_queue.min(bulk_queue));
            interactive.priority = Some((priority.clone(), true));
            bulk.priority = Some((priority, false));
            return (interactive, bulk);
        }
        let (interactive, bulk) =
            QueuedMutationLimiter::partition(workers, per_user, queue, per_user_queue);
        let service = |class: QueuedMutationLimiter| Self {
            limiter: class.limiter,
            admission: class.admission,
            observation: None,
            priority: None,
        };
        (service(interactive), service(bulk))
    }

    /// Decoding for visitors of share links, apart from both classes of
    /// `partition`. It has as many workers as one of their users may occupy.
    pub fn for_links(workers: usize, per_user: usize, queue: usize) -> Self {
        let workers = per_user.min(workers.div_ceil(2));
        Self::new(workers, workers, queue, queue)
    }

    pub fn observed(mut self, metrics: Metrics, class: &'static str) -> Self {
        self.observation = Some((metrics, class));
        self
    }

    pub async fn run<T, Operation>(
        &self,
        user_id: &str,
        operation: Operation,
    ) -> Result<T, VaultValidationError>
    where
        T: Send + 'static,
        Operation: FnOnce() -> T + Send + 'static,
    {
        crate::db::release_request_connection().await;
        // Take the user's bounded queue slot before the global slot. A single user can therefore
        // fill only their own admission budget instead of occupying the entire global queue while
        // waiting for their smaller worker allowance.
        let started = Instant::now();
        let admission = self.admission.try_acquire(user_id).map_err(|()| {
            if let Some((metrics, class)) = &self.observation {
                metrics.record_admission_wait(class, started.elapsed(), false);
            }
            VaultValidationError::Busy
        })?;
        let worker = self.limiter.acquire(user_id).await;
        let priority = if let Some((admission, interactive)) = &self.priority {
            Some(admission.acquire(*interactive).await)
        } else {
            None
        };
        if let Some((metrics, class)) = &self.observation {
            metrics.record_admission_wait(class, started.elapsed(), true);
        }

        tokio::task::spawn_blocking(move || {
            let _admission = admission;
            let _worker = worker;
            let _priority = priority;
            operation()
        })
        .await
        .map_err(VaultValidationError::Worker)
    }
}

impl BodyMemory {
    /// `places` is the number of changes that run at the same time.
    pub fn new(places: usize) -> Self {
        Self {
            bodies: MutationLimiter::new(BODIES_IN_MEMORY, BODIES_IN_MEMORY_PER_USER),
            units: MutationLimiter::new(
                places * BODY_BYTES_PER_PLACE / BODY_UNIT_BYTES,
                BODY_BYTES_PER_USER / BODY_UNIT_BYTES,
            ),
        }
    }

    pub fn admit(&self, user_id: &str) -> Result<HeldBody, LoadShedError> {
        let body = self
            .bodies
            .try_acquire(user_id)
            .map_err(|()| LoadShedError::too_many_requests("too many requests are arriving"))?;
        Ok(HeldBody {
            memory: self.clone(),
            user_id: user_id.to_owned(),
            _body: body,
            units: Vec::new(),
        })
    }
}

impl HeldBody {
    /// Accounts for a body that has grown to `length` bytes.
    pub fn grow(&mut self, length: usize) -> Result<(), LoadShedError> {
        while (self.units.len() + 1) * BODY_UNIT_BYTES < length {
            let unit = self
                .memory
                .units
                .try_acquire(&self.user_id)
                .map_err(|()| LoadShedError::too_many_requests("too much data is arriving"))?;
            self.units.push(unit);
        }
        Ok(())
    }

    /// Ties the memory to the bytes: it is free once their last user is done.
    pub fn attach(self, bytes: Bytes) -> Bytes {
        Bytes::from_owner(HeldBytes { bytes, _held: self })
    }
}

impl QueuedMutationLimiter {
    pub fn new(
        worker_count: usize,
        per_user: usize,
        queue_capacity: usize,
        per_user_queue_capacity: usize,
    ) -> Self {
        assert!(
            worker_count > 0
                && per_user > 0
                && queue_capacity >= worker_count
                && per_user_queue_capacity >= per_user
                && per_user_queue_capacity <= queue_capacity
        );
        Self {
            limiter: MutationLimiter::new(worker_count, per_user.min(worker_count)),
            admission: MutationLimiter::new(queue_capacity, per_user_queue_capacity),
        }
    }

    /// Partition the existing total budget, reserving both worker and admission capacity.
    /// A deliberately one-worker deployment cannot isolate classes and shares its sole worker.
    pub fn partition(
        workers: usize,
        per_user: usize,
        queue: usize,
        per_user_queue: usize,
    ) -> (Self, Self) {
        if workers == 1 {
            let shared = Self::new(workers, per_user, queue, per_user_queue);
            return (shared.clone(), shared);
        }
        let interactive_workers = workers.div_ceil(2);
        let bulk_workers = workers - interactive_workers;
        let interactive_queue = queue.div_ceil(2).max(interactive_workers);
        let bulk_queue = (queue - interactive_queue).max(bulk_workers);
        let class = |workers: usize, queue: usize| {
            Self::new(
                workers,
                per_user.min(workers),
                queue,
                per_user_queue.min(queue).max(per_user.min(workers)),
            )
        };
        (
            class(interactive_workers, interactive_queue),
            class(bulk_workers, bulk_queue),
        )
    }

    /// The budget for visitors of share links, on top of both classes of
    /// `partition`. All of them get the workers that one user has for browsing
    /// and no more, because each may hold a request connection. One client gets
    /// one of those and a quarter of a user's places, so that filling the queue
    /// takes many networks.
    pub fn for_links(workers: usize, per_user: usize, queue: usize, per_user_queue: usize) -> Self {
        let workers = Self::link_workers(workers, per_user);
        Self::new(workers, 1, queue, per_user_queue.div_ceil(4))
    }

    /// The places of a `for_links` budget that requests may take whose link has
    /// not opened anything yet. The rest is for visitors of real links.
    pub fn unproven(&self) -> MutationLimiter {
        MutationLimiter::new(
            self.admission.global.available_permits().div_ceil(2),
            self.admission.per_user,
        )
    }

    pub fn link_workers(workers: usize, per_user: usize) -> usize {
        per_user.min(workers.div_ceil(2))
    }

    /// Takes a free worker without waiting. Tokio semaphores hand released
    /// permits to queued waiters first, so this cannot overtake the queue.
    pub fn try_acquire_now(&self, user_id: &str) -> Option<QueuedMutationPermit> {
        let admission = self.admission.try_acquire(user_id).ok()?;
        let worker = self.limiter.try_acquire(user_id).ok()?;
        Some(QueuedMutationPermit {
            _admission: admission,
            _worker: worker,
            waited: false,
        })
    }

    pub async fn acquire(&self, user_id: &str) -> Result<QueuedMutationPermit, LoadShedError> {
        crate::db::release_request_connection().await;
        let admission = self.admission.try_acquire(user_id).map_err(|()| {
            LoadShedError::service_unavailable("recursive operation capacity is full")
        })?;
        let worker = self.limiter.acquire(user_id).await;
        Ok(QueuedMutationPermit {
            _admission: admission,
            _worker: worker,
            waited: true,
        })
    }
}

impl AppState {
    pub fn upload_control_waiting(places: usize, per_user: usize) -> MutationLimiter {
        MutationLimiter::new(
            places * UPLOAD_CONTROL_WAITING_PER_PLACE,
            per_user * UPLOAD_CONTROL_WAITING_PER_USER_PLACE,
        )
    }

    /// Takes one of the shared places for changes. Callers read the request
    /// first: a place is for work, never for a client that is still sending.
    pub async fn acquire_upload_control(
        &self,
        request: &HttpRequest,
        user_id: &str,
    ) -> actix_web::Result<MutationPermit> {
        if let Ok(permit) = self.upload_control_limiter.try_acquire(user_id) {
            return Ok(permit);
        }
        let full = || LoadShedError::too_many_requests("vault mutation capacity is full");
        let _waiting = self
            .upload_control_waiting
            .try_acquire(user_id)
            .map_err(|()| full())?;
        self.db.release_request_connection().await;
        let permit = tokio::time::timeout(
            UPLOAD_CONTROL_WAIT,
            self.upload_control_limiter.acquire(user_id),
        )
        .await
        .map_err(|_| full())?;
        crate::auth::revalidate_principal(self, request).await?;
        self.db.release_request_connection().await;
        Ok(permit)
    }

    pub async fn acquire_recursive_operation(
        &self,
        user_id: &str,
    ) -> Result<QueuedMutationPermit, LoadShedError> {
        // An idle worker keeps the request connection and the loaded session.
        if let Some(permit) = self.recursive_operation_limiter.try_acquire_now(user_id) {
            self.metrics
                .record_admission_wait("bulk", Duration::ZERO, true);
            return Ok(permit);
        }
        self.db.release_request_connection().await;
        let started = Instant::now();
        let result = self.recursive_operation_limiter.acquire(user_id).await;
        self.metrics
            .record_admission_wait("bulk", started.elapsed(), result.is_ok());
        result
    }

    pub async fn acquire_interactive_operation(
        &self,
        user_id: &str,
    ) -> Result<QueuedMutationPermit, LoadShedError> {
        if let Some(permit) = self.interactive_operation_limiter.try_acquire_now(user_id) {
            self.metrics
                .record_admission_wait("interactive", Duration::ZERO, true);
            return Ok(permit);
        }
        self.db.release_request_connection().await;
        let started = Instant::now();
        let result = self.interactive_operation_limiter.acquire(user_id).await;
        self.metrics
            .record_admission_wait("interactive", started.elapsed(), result.is_ok());
        result
    }

    /// Admits a request that a share link's visitor may send without signing
    /// in. `client` identifies where it came from; the caller chooses the link
    /// id and the token, so those cannot share out the budget. `access` is what
    /// opens the link. Until it has, the request competes only with others that
    /// may be made up as well.
    pub async fn acquire_link_operation(
        &self,
        client: &str,
        access: &[u8],
    ) -> Result<LinkPermit, LoadShedError> {
        let unproven = if self.proven_links.is_known(0, access) {
            None
        } else {
            let place = self.unproven_links.try_acquire(client).map_err(|()| {
                LoadShedError::service_unavailable("too many share links are being opened")
            })?;
            Some(place)
        };
        let admitted = |permit| LinkPermit {
            _permit: permit,
            _unproven: unproven,
        };
        if let Some(permit) = self.link_operation_limiter.try_acquire_now(client) {
            self.metrics
                .record_admission_wait("link", Duration::ZERO, true);
            return Ok(admitted(permit));
        }
        self.db.release_request_connection().await;
        let started = Instant::now();
        let result = self.link_operation_limiter.acquire(client).await;
        self.metrics
            .record_admission_wait("link", started.elapsed(), result.is_ok());
        result.map(admitted)
    }

    /// Remembers for a while that `access` opened a share link.
    pub fn link_opened(&self, access: &[u8]) {
        self.proven_links.count(0, access);
    }
}

impl AsyncOperationService {
    pub fn new(
        worker_count: usize,
        per_user: usize,
        queue_capacity: usize,
        per_user_queue_capacity: usize,
    ) -> Self {
        assert!(
            worker_count > 0
                && per_user > 0
                && queue_capacity >= worker_count
                && per_user_queue_capacity >= per_user
                && per_user_queue_capacity <= queue_capacity
        );
        Self {
            limiter: MutationLimiter::new(worker_count, per_user.min(worker_count)),
            admission: MutationLimiter::new(queue_capacity, per_user_queue_capacity),
        }
    }

    pub async fn run<T, Operation>(
        &self,
        user_id: &str,
        operation: Operation,
    ) -> Result<T, LoadShedError>
    where
        Operation: Future<Output = T>,
    {
        crate::db::release_request_connection().await;
        let _admission = self
            .admission
            .try_acquire(user_id)
            .map_err(|()| LoadShedError::service_unavailable("storage operation queue is full"))?;
        let _worker = self.limiter.acquire(user_id).await;
        Ok(operation.await)
    }
}

impl MutationLimiter {
    pub fn new(global: usize, per_user: usize) -> Self {
        assert!(global > 0 && per_user > 0);
        Self {
            global: Arc::new(Semaphore::new(global)),
            users: Arc::new(Mutex::new(HashMap::new())),
            per_user,
        }
    }

    pub async fn acquire(&self, user_id: &str) -> MutationPermit {
        let user_limiter = self.user_limiter(user_id);
        let user = user_limiter
            .acquire_owned()
            .await
            .expect("mutation limiter is never closed");
        let global = Arc::clone(&self.global)
            .acquire_owned()
            .await
            .expect("mutation limiter is never closed");

        MutationPermit {
            _user: user,
            _global: global,
        }
    }

    pub fn try_acquire(&self, user_id: &str) -> Result<MutationPermit, ()> {
        let user = self
            .user_limiter(user_id)
            .try_acquire_owned()
            .map_err(|_| ())?;
        let global = Arc::clone(&self.global)
            .try_acquire_owned()
            .map_err(|_| ())?;
        Ok(MutationPermit {
            _user: user,
            _global: global,
        })
    }

    fn user_limiter(&self, user_id: &str) -> Arc<Semaphore> {
        let mut users = self.users.lock().unwrap_or_else(|error| error.into_inner());
        if users.len() > 1_024 {
            users.retain(|_, limiter| limiter.strong_count() > 0);
        }
        if let Some(limiter) = users.get(user_id).and_then(Weak::upgrade) {
            limiter
        } else {
            let limiter = Arc::new(Semaphore::new(self.per_user));
            users.insert(user_id.to_owned(), Arc::downgrade(&limiter));
            limiter
        }
    }
}

#[cfg(test)]
pub(crate) async fn database_test_state(pool_size: usize) -> actix_web::web::Data<AppState> {
    let mut config = Config::from_env().expect("test configuration");
    config.e2ee_mode = crate::config::E2eeMode::Migrate;
    config.storage_backend = "local".to_owned();
    config.storage_path = std::env::temp_dir()
        .join("aeralyth-resource-tests")
        .display()
        .to_string();
    let metrics = Metrics::new(&config);
    let settings = crate::db::DatabasePoolSettings {
        role: crate::db::PoolRole::Request,
        max_size: pool_size,
        min_size: pool_size,
        checkout_queue_capacity: pool_size * 4,
        wait_timeout: Duration::from_millis(250),
        max_lifetime: Duration::from_secs(1800),
        lifetime_jitter: Duration::from_secs(600),
    };
    let db = Database::create(&config.database_url, settings, metrics.clone())
        .await
        .unwrap();
    let maintenance = Database::create(
        &config.database_url,
        crate::db::DatabasePoolSettings {
            role: crate::db::PoolRole::Maintenance,
            ..settings
        },
        metrics.clone(),
    )
    .await
    .unwrap();
    let storage = Storage::create(&config, metrics.clone()).await.unwrap();
    let (interactive_operation_limiter, recursive_operation_limiter) =
        QueuedMutationLimiter::partition(2, 1, 8, 4);
    actix_web::web::Data::new(AppState {
        config,
        database_pools: DatabasePoolMonitor::new(&db, &maintenance),
        db,
        database_readiness: ReadinessCache::new(Duration::from_secs(1)),
        metrics,
        passwords: PasswordService::new(1, 4).unwrap(),
        login_rate_limiter: LoginRateLimiter::new(Duration::from_secs(60), 10, 10),
        sign_in_version: crate::credentials::SIGN_IN_VERSION,
        visitors: crate::visitors::VisitorBudget::new(10),
        accounts: crate::accounts::AccountLimits::new(),
        session_use: crate::accounts::SessionUse::default(),
        storage,
        bucket_usage: crate::bucket_usage::BucketUsageCache::new(maintenance),
        realtime: crate::realtime::RealtimeHub::new(),
        inline_windows: MutationLimiter::new(1, 1),
        upload_control_limiter: MutationLimiter::new(8, 4),
        upload_control_waiting: AppState::upload_control_waiting(8, 4),
        body_memory: BodyMemory::new(8),
        recursive_operation_limiter,
        interactive_operation_limiter,
        unproven_links: QueuedMutationLimiter::for_links(2, 1, 8, 4).unproven(),
        proven_links: crate::passwords::UseCounter::small(PROVEN_LINK_WINDOW),
        link_operation_limiter: QueuedMutationLimiter::for_links(2, 1, 8, 4),
        storage_operations: AsyncOperationService::new(1, 1, 4, 2),
        url_signing: AsyncOperationService::new(1, 1, 4, 2),
        vault_validation: VaultValidationService::new(1, 1, 4, 2),
        interactive_validation: VaultValidationService::new(1, 1, 4, 2),
        link_validation: VaultValidationService::for_links(1, 1, 4),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use actix_web::ResponseError;

    use bytes::Bytes;

    use super::{
        AsyncOperationService, BODIES_IN_MEMORY_PER_USER, BodyMemory, LoadShedError,
        MutationLimiter, QueuedMutationLimiter, VaultValidationError, VaultValidationService,
    };

    const MIB: usize = 1024 * 1024;

    #[test]
    fn arriving_bodies_are_bounded_per_user_and_in_total() {
        let memory = BodyMemory::new(8);
        let mut largest = memory.admit("user-a").unwrap();
        largest.grow(64 * MIB).unwrap();
        let mut batches = memory.admit("user-a").unwrap();
        batches.grow(32 * MIB).unwrap();
        let mut more = memory.admit("user-a").unwrap();
        assert_eq!(
            more.grow(MIB).unwrap_err().error_response().status(),
            actix_web::http::StatusCode::TOO_MANY_REQUESTS
        );
        memory.admit("user-b").unwrap().grow(64 * MIB).unwrap();

        let shared = BodyMemory::new(1);
        let mut body = shared.admit("user-a").unwrap();
        body.grow(64 * MIB).unwrap();
        // A small request does not need the bytes that large ones share.
        let mut other = shared.admit("user-b").unwrap();
        other.grow(16 * 1024).unwrap();
        assert!(other.grow(MIB).is_err());
        // The memory is taken for as long as any part of the body is in use.
        let bytes = body.attach(Bytes::from(vec![1_u8; 32]));
        let part = bytes.slice(4..8);
        drop(bytes);
        assert!(other.grow(MIB).is_err());
        drop(part);
        other.grow(MIB).unwrap();

        let requests = (0..BODIES_IN_MEMORY_PER_USER)
            .map(|_| memory.admit("user-c").unwrap())
            .collect::<Vec<_>>();
        assert!(memory.admit("user-c").is_err());
        assert!(memory.admit("user-d").is_ok());
        drop(requests);
        assert!(memory.admit("user-c").is_ok());
    }

    #[test]
    fn a_place_for_changes_is_taken_after_the_request_has_arrived() {
        let mut checked = 0;
        for source in [
            include_str!("routes/files.rs"),
            include_str!("routes/vault.rs"),
            include_str!("routes/vault_inline_uploads.rs"),
            include_str!("routes/vault_links.rs"),
            include_str!("routes/vault_move.rs"),
        ] {
            for handler in source.split("\npub async fn ").skip(1) {
                let handler = handler.split("\n}\n").next().unwrap();
                let name = handler.split('(').next().unwrap();
                let first = |markers: &[&str]| {
                    markers
                        .iter()
                        .filter_map(|marker| handler.find(marker))
                        .min()
                };
                let Some(place) = first(&["acquire_upload_control(", "upload_control_limiter"])
                else {
                    continue;
                };
                let Some(body) = first(&[
                    "parse_json_body::<",
                    "decode_json_body::<",
                    "parse_account_material(",
                    "read_publication_body(",
                    "_publication(&state, &",
                ]) else {
                    continue;
                };
                assert!(body < place, "{name} takes a place before its body");
                for shared in [
                    "acquire_recursive_operation(",
                    "acquire_interactive_operation(",
                ] {
                    assert!(
                        handler.find(shared).is_none_or(|position| body < position),
                        "{name} takes a worker before its body"
                    );
                }
                checked += 1;
            }
        }
        assert_eq!(checked, 24);
    }

    #[actix_web::test]
    async fn mutation_limiter_caps_each_user_without_blocking_other_users() {
        let limiter = MutationLimiter::new(4, 2);
        let first = limiter.acquire("user-a").await;
        let second = limiter.acquire("user-a").await;
        let other_user =
            tokio::time::timeout(Duration::from_millis(250), limiter.acquire("user-b"))
                .await
                .expect("another user should retain capacity");
        assert!(
            tokio::time::timeout(Duration::from_millis(10), limiter.acquire("user-a"))
                .await
                .is_err()
        );

        drop(first);
        tokio::time::timeout(Duration::from_millis(250), limiter.acquire("user-a"))
            .await
            .expect("released per-user capacity should be reusable");
        drop(second);
        drop(other_user);
    }

    #[actix_web::test]
    async fn direct_admission_sheds_instead_of_creating_unbounded_waiters() {
        let limiter = MutationLimiter::new(1, 1);
        let _active = limiter.try_acquire("user-a").unwrap();

        assert!(limiter.try_acquire("user-b").is_err());

        let response = LoadShedError::too_many_requests("upload capacity is full").error_response();
        assert_eq!(
            response.status(),
            actix_web::http::StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(response.headers().get("retry-after").unwrap(), "1");

        // Password attempts come back by the minute.
        let response = LoadShedError::too_many_attempts("too many sign-ins").error_response();
        assert_eq!(
            response.status(),
            actix_web::http::StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(response.headers().get("retry-after").unwrap(), "60");
    }

    #[actix_web::test]
    async fn queued_mutation_limiter_waits_for_normal_overlap_and_sheds_excess() {
        let limiter = QueuedMutationLimiter::new(1, 1, 2, 2);
        let active = limiter.acquire("user-a").await.unwrap();
        let waiting_limiter = limiter.clone();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let waiting = actix_web::rt::spawn(async move {
            started_tx.send(()).unwrap();
            waiting_limiter.acquire("user-a").await.unwrap()
        });
        started_rx.await.unwrap();

        let rejected = match limiter.acquire("user-a").await {
            Err(error) => error,
            Ok(_) => panic!("a third same-user operation must exceed the bounded queue"),
        };
        assert_eq!(
            rejected.error_response().status(),
            actix_web::http::StatusCode::SERVICE_UNAVAILABLE
        );

        drop(active);
        tokio::time::timeout(Duration::from_millis(250), waiting)
            .await
            .expect("one bounded waiter should receive the released worker slot")
            .unwrap();
    }

    #[test]
    fn recursive_queue_does_not_hold_a_request_database_connection_while_waiting() {
        let source = include_str!("state.rs");
        let helper = source
            .split_once("pub async fn acquire_recursive_operation(")
            .and_then(|(_, tail)| tail.split_once("impl AsyncOperationService"))
            .map(|(helper, _)| helper)
            .expect("recursive acquisition helper source should remain inspectable");
        let release = helper
            .find("release_request_connection")
            .expect("the request-scoped database connection must be released");
        let wait = helper
            .find("recursive_operation_limiter.acquire")
            .expect("the bounded recursive queue must be acquired");
        assert!(release < wait);
    }

    #[actix_web::test]
    async fn async_operation_queue_is_bounded_and_returns_retry_hint() {
        let service = AsyncOperationService::new(1, 1, 1, 1);
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let active_service = service.clone();
        let active = actix_web::rt::spawn(async move {
            active_service
                .run("user-a", async move {
                    started_tx.send(()).unwrap();
                    release_rx.await.unwrap();
                })
                .await
        });
        started_rx.await.unwrap();

        let rejected = service.run("user-b", async {}).await.unwrap_err();
        let response = rejected.error_response();
        assert_eq!(
            response.status(),
            actix_web::http::StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(response.headers().get("retry-after").unwrap(), "1");

        release_tx.send(()).unwrap();
        active.await.unwrap().unwrap();
    }

    #[actix_web::test]
    async fn vault_validation_is_bounded_and_does_not_stall_async_progress() {
        let service = VaultValidationService::new(2, 2, 4, 4);
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..4 {
            let service = service.clone();
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            tasks.push(actix_web::rt::spawn(async move {
                service
                    .run("user-a", move || {
                        let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(now, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(100));
                        active.fetch_sub(1, Ordering::SeqCst);
                    })
                    .await
            }));
        }

        tokio::time::timeout(Duration::from_millis(250), async {
            while active.load(Ordering::SeqCst) < 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("two validation workers should be actively running");
        tokio::time::timeout(Duration::from_millis(20), async {
            tokio::time::sleep(Duration::from_millis(5)).await;
        })
        .await
        .expect("health-sized async work must progress while validation is active");
        for task in tasks {
            task.await.unwrap().unwrap();
        }
        assert_eq!(peak.load(Ordering::SeqCst), 2);
    }

    #[actix_web::test]
    async fn vault_validation_rejects_work_beyond_its_bounded_queue() {
        let service = VaultValidationService::new(1, 1, 1, 1);
        let (started_tx, started_rx) = std::sync::mpsc::sync_channel(0);
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel(0);
        let first_service = service.clone();
        let first = actix_web::rt::spawn(async move {
            first_service
                .run("user-a", move || {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                })
                .await
        });
        tokio::task::spawn_blocking(move || started_rx.recv().unwrap())
            .await
            .unwrap();

        assert!(matches!(
            service.run("user-b", || ()).await,
            Err(VaultValidationError::Busy)
        ));
        release_tx.send(()).unwrap();
        first.await.unwrap().unwrap();
    }

    #[actix_web::test]
    async fn vault_validation_admission_preserves_capacity_for_other_users() {
        let service = VaultValidationService::new(2, 1, 2, 1);
        let (started_tx, started_rx) = std::sync::mpsc::sync_channel(0);
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel(0);
        let first_service = service.clone();
        let first = actix_web::rt::spawn(async move {
            first_service
                .run("user-a", move || {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                })
                .await
        });
        tokio::task::spawn_blocking(move || started_rx.recv().unwrap())
            .await
            .unwrap();

        assert!(matches!(
            service.run("user-a", || ()).await,
            Err(VaultValidationError::Busy)
        ));
        let other =
            tokio::time::timeout(Duration::from_millis(100), service.run("user-b", || 42_u8))
                .await
                .expect("another user must retain global admission and worker capacity")
                .unwrap();
        assert_eq!(other, 42);

        release_tx.send(()).unwrap();
        first.await.unwrap().unwrap();
    }
    #[actix_web::test]
    async fn idle_admission_does_not_wait_or_release_the_request_connection() {
        let limiter = QueuedMutationLimiter::new(1, 1, 4, 4);
        let fast = limiter
            .try_acquire_now("user")
            .expect("an idle worker is taken without waiting");
        assert!(!fast.waited());
        assert!(limiter.try_acquire_now("user").is_none());
        drop(fast);
        let queued = limiter.acquire("user").await.unwrap();
        assert!(
            queued.waited(),
            "the queued path must ask callers to revalidate"
        );
    }

    #[actix_web::test]
    async fn the_fast_path_cannot_overtake_a_queued_waiter() {
        let limiter = QueuedMutationLimiter::new(1, 1, 4, 4);
        let held = limiter.try_acquire_now("holder").unwrap();
        let waiting_limiter = limiter.clone();
        let waiter =
            actix_web::rt::spawn(async move { waiting_limiter.acquire("waiter").await.unwrap() });
        tokio::task::yield_now().await;
        drop(held);
        assert!(
            limiter.try_acquire_now("arrival").is_none(),
            "a released worker belongs to the queued waiter"
        );
        let granted = waiter.await.unwrap();
        assert!(granted.waited());
    }

    #[test]
    fn admission_tries_an_idle_worker_before_releasing_the_connection() {
        let source = include_str!("state.rs");
        for (start, limiter) in [
            (
                "pub async fn acquire_recursive_operation(",
                "recursive_operation_limiter",
            ),
            (
                "pub async fn acquire_interactive_operation(",
                "interactive_operation_limiter",
            ),
            (
                "pub async fn acquire_link_operation(",
                "link_operation_limiter",
            ),
        ] {
            let helper = source
                .split_once(start)
                .and_then(|(_, tail)| tail.split_once("\n    }\n"))
                .map(|(helper, _)| helper)
                .expect("admission helper source should remain inspectable");
            let fast = helper
                .find(&format!("{limiter}.try_acquire_now"))
                .expect("admission must try an idle worker first");
            let release = helper.find("release_request_connection").unwrap();
            let wait = helper.find(&format!("{limiter}.acquire(")).unwrap();
            assert!(fast < release && release < wait);
        }
    }

    #[actix_web::test]
    async fn interactive_and_bulk_reservations_make_independent_progress() {
        let (interactive, bulk) = QueuedMutationLimiter::partition(2, 1, 8, 4);
        let held_bulk = bulk.acquire("same-user").await.unwrap();
        let browse =
            tokio::time::timeout(Duration::from_millis(100), interactive.acquire("same-user"))
                .await
                .expect("browsing cannot queue behind the same user's bulk work")
                .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(10), bulk.acquire("other-user"))
                .await
                .is_err()
        );
        drop(held_bulk);
        let bulk_progress =
            tokio::time::timeout(Duration::from_millis(100), bulk.acquire("same-user"))
                .await
                .expect("bulk retains its reserved worker under browsing")
                .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(10), interactive.acquire("other-user"))
                .await
                .is_err()
        );
        drop((browse, bulk_progress));
    }
    #[actix_web::test]
    async fn link_visitors_cannot_take_capacity_from_signed_in_users() {
        // The defaults for a pool of eight connections.
        let (interactive, bulk) = QueuedMutationLimiter::partition(6, 2, 48, 16);
        let links = QueuedMutationLimiter::for_links(6, 2, 48, 16);

        // One visitor leaves a link worker to the others.
        let held = links.try_acquire_now("visitor").unwrap();
        assert!(links.try_acquire_now("visitor").is_none());
        let other = links.try_acquire_now("other").unwrap();
        assert!(links.try_acquire_now("third").is_none());

        let mut waiting = Vec::new();
        for index in 0..200 {
            let links = links.clone();
            waiting.push(actix_web::rt::spawn(async move {
                links.acquire(&format!("client-{}", index / 5)).await
            }));
        }
        while links.admission.global.available_permits() > 0 {
            tokio::task::yield_now().await;
        }

        // The links are full, and every place of the other classes is free.
        for (class, workers) in [(&interactive, 3), (&bulk, 3)] {
            let permits = (0..workers)
                .map(|index| {
                    class
                        .try_acquire_now(&format!("user-{index}"))
                        .expect("a signed-in user finds an idle worker")
                })
                .collect::<Vec<_>>();
            assert_eq!(permits.len(), workers);
            assert_eq!(class.admission.global.available_permits(), 24 - workers);
        }
        let refused = links.acquire("late").await.err().expect("links are full");
        assert_eq!(
            refused.error_response().status(),
            actix_web::http::StatusCode::SERVICE_UNAVAILABLE
        );

        // One client cannot fill the queue by itself.
        for task in waiting {
            task.abort();
        }
        drop((held, other));
        while links.admission.global.available_permits() < 48 {
            tokio::task::yield_now().await;
        }
        let mut places = Vec::new();
        while let Ok(place) = links.admission.try_acquire("flooder") {
            places.push(place);
        }
        assert_eq!(places.len(), 4);
        // Links that never opened anything get half of the places.
        assert_eq!(links.unproven().global.available_permits(), 22);
        drop(links.try_acquire_now("visitor").expect("room for others"));
    }

    #[test]
    fn link_budgets_fit_every_configuration() {
        for workers in 1..=16 {
            for per_user in 1..=workers {
                let links = QueuedMutationLimiter::for_links(workers, per_user, workers, per_user);
                assert!(links.limiter.per_user <= per_user);
                VaultValidationService::for_links(workers, per_user, 32);
            }
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn storage_admission_wait_releases_the_request_pool() {
        let state = super::database_test_state(1).await;
        let service = state.storage_operations.clone();
        let (release, wait) = tokio::sync::oneshot::channel::<()>();
        let (occupied, occupied_rx) = tokio::sync::oneshot::channel::<()>();
        let provider = actix_web::rt::spawn(async move {
            service
                .run("provider-user", async {
                    occupied.send(()).unwrap();
                    wait.await.unwrap();
                })
                .await
                .unwrap();
        });
        occupied_rx.await.unwrap();
        let (queued, queued_rx) = tokio::sync::oneshot::channel::<()>();
        let waiting = crate::db::scope_request(async {
            state.db.query_one("SELECT 1", &[]).await.unwrap();
            queued.send(()).unwrap();
            state
                .storage_operations
                .run("waiting-user", async { 42 })
                .await
                .unwrap()
        });
        let browse = async {
            queued_rx.await.unwrap();
            tokio::task::yield_now().await;
            tokio::time::timeout(
                Duration::from_millis(150),
                state.db.query_one("SELECT 1", &[]),
            )
            .await
            .expect("storage waiter must release authentication's only connection")
            .unwrap();
            release.send(()).unwrap();
        };
        let ((result, _), ()) = tokio::join!(waiting, browse);
        assert_eq!(result, 42);
        provider.await.unwrap();
        assert_eq!(state.db.status().available, state.db.status().size);
    }
    #[actix_web::test]
    async fn metadata_cpu_capacity_is_reserved_during_publication_validation() {
        let (interactive, bulk) = VaultValidationService::partition(2, 1, 8, 4);
        let (release, receive) = std::sync::mpsc::channel();
        let (started, ready) = tokio::sync::oneshot::channel();
        let publication = actix_web::rt::spawn(async move {
            bulk.run("same-user", move || {
                started.send(()).unwrap();
                receive.recv().unwrap();
            })
            .await
            .unwrap();
        });
        ready.await.unwrap();
        let metadata = tokio::time::timeout(
            Duration::from_millis(100),
            interactive.run("same-user", || 42),
        )
        .await
        .expect("metadata CPU must not queue behind publication validation")
        .unwrap();
        assert_eq!(metadata, 42);
        release.send(()).unwrap();
        publication.await.unwrap();
    }
    #[actix_web::test]
    async fn single_cpu_prioritizes_metadata_without_adding_a_worker() {
        let (interactive, bulk) = VaultValidationService::partition(1, 1, 8, 4);
        let order = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (release, receive) = std::sync::mpsc::channel();
        let (started, ready) = tokio::sync::oneshot::channel();
        let active_service = bulk.clone();
        let active = actix_web::rt::spawn(async move {
            active_service
                .run("same-user", move || {
                    started.send(()).unwrap();
                    receive.recv().unwrap();
                })
                .await
                .unwrap();
        });
        ready.await.unwrap();
        let bulk_order = order.clone();
        let queued_bulk = actix_web::rt::spawn(async move {
            bulk.run("same-user", move || bulk_order.lock().unwrap().push("bulk"))
                .await
                .unwrap();
        });
        let interactive_service = interactive.clone();
        let interactive_order = order.clone();
        let metadata = actix_web::rt::spawn(async move {
            interactive_service
                .run("same-user", move || {
                    interactive_order.lock().unwrap().push("metadata")
                })
                .await
                .unwrap();
        });
        let priority = &interactive.priority.as_ref().unwrap().0;
        tokio::time::timeout(Duration::from_millis(100), async {
            loop {
                if priority.state.lock().unwrap().interactive_waiters == 1 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(
            order.lock().unwrap().is_empty(),
            "a second CPU operation must not start while the only worker is active"
        );
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            active.await.unwrap();
            metadata.await.unwrap();
            queued_bulk.await.unwrap();
        })
        .await
        .unwrap();
        assert_eq!(*order.lock().unwrap(), vec!["metadata", "bulk"]);
    }

    #[actix_web::test]
    async fn single_cpu_cancelled_waiter_does_not_block_other_class() {
        let priority = super::PriorityCpuAdmission::new();
        let held = priority.acquire(false).await;
        let waiting = priority.clone();
        let task = actix_web::rt::spawn(async move { waiting.acquire(true).await });
        while priority.state.lock().unwrap().interactive_waiters == 0 {
            tokio::task::yield_now().await;
        }
        task.abort();
        assert!(task.await.is_err());
        assert_eq!(priority.state.lock().unwrap().interactive_waiters, 0);
        drop(held);
        let _permit = tokio::time::timeout(Duration::from_millis(100), priority.acquire(false))
            .await
            .unwrap();
    }
}
