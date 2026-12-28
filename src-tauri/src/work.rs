//! 后台重活的**优先级队列 + 同 key 单飞**（`specs/editor-session-pipeline.md` §4.3）。
//!
//! # 为什么需要它
//!
//! 以前「大图预览 / 定稿快照 / 缩略图预热 / 导出预览」各自 `std::thread::spawn` 或
//! 直接跑在阻塞池上：前台切图解码要和一屋子批量渲染抢同一条 RAW 管道，
//! 同一张画面还可能被两条链各渲一遍（一次 BM3D 就是十几秒）。
//!
//! 这里给重活一条**统一的队列**，三件事：
//!
//! * **优先级**（P0 交互 / P1 前台等待 / P2 预热 / P3 批量）—— 批量排满时高优先可插队；
//! * **key 去重** —— 同一个 key 的任务排队或执行中，就不重复入队；
//! * **同 key 单飞**（[`WorkQueue::run`]）—— 第二个调用者**等**第一个的结果（条件变量，不轮询）。
//!
//! 取消用 [`CancelToken`]：长任务在检查点看它；排队中被取消的任务由工作线程直接跳过。
//! **不抢占已经开跑的任务**（那要每个任务自己配合），但排队中的一定能丢掉。
//!
//! # 边界
//!
//! 这是**进程级**资源（挂 Tauri state），`Default` = 2 条工作线程：一条足够跑重活，
//! 第二条让「等 RAW 管道」与「纯 CPU 编码」不互相堵死。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// 优先级（**数值越小越先跑**）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    /// 预热（1920 预览、邻图预取、缩略图后台补）。
    Warm = 0,
    /// 批量（定稿快照、raw-original 小图、AI 批处理）。
    Batch = 1,
}

/// 队列级数 = `Priority` 的变体数（`priority as usize` 直接当下标）。
///
/// 2026-12-27 收敛为两级：生产代码只构造 `Warm` 与 `Batch`，原先的
/// `Interactive` / `Foreground` 从未被构造（4 级队列里 2 级永远空），已删除；
/// 是否要恢复更细的优先级见 `.agents/memory/FUTURE.md` 的 should 档登记。
const LEVELS: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WorkScope {
    Global,
    Editor(u64),
}

thread_local! {
    /// 当前线程是不是这条队列的工作线程（嵌套等待要用它避险）。
    static ON_WORKER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// 当前线程是队列工作线程吗。
///
/// 用在「等另一个同 key 任务」的地方：在工作线程上等同一个队列的另一个任务
/// 可能把工作线程全占满而让被等的任务永远排不上（自录死锁）——
/// 这种情况下调用方宁可自己直接干。
#[must_use]
pub fn on_worker_thread() -> bool {
    ON_WORKER.with(std::cell::Cell::get)
}

/// 取消令牌：长任务在检查点看它，取消后提前收工（结果丢弃）。
#[derive(Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    /// 新的（未取消）令牌。
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// 标记取消（幂等）。
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    /// 被取消了吗。
    #[must_use]
    pub fn cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    /// 是不是同一份令牌（同一个任务的身份）。
    ///
    /// 用来回答「映射里这一条还属不属于我刚跑完的那个任务」：被取消的旧任务
    /// 收尾时不能把同 key 的新任务从 `inflight` 里误删。
    #[must_use]
    pub fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

/// 一个 key 的完成状态：等待者（[`WorkQueue::run`] / [`WorkQueue::wait`]）从这里醒来。
#[derive(Default)]
struct Slot {
    result: Mutex<Option<Result<(), String>>>,
    ready: Condvar,
    /// 合并进来的重复请求数（只用于诊断，不影响调度）。
    duplicates: std::sync::atomic::AtomicUsize,
}

impl Slot {
    fn note_duplicate(&self, key: &str) {
        let ordinal = self.duplicates.fetch_add(1, Ordering::Relaxed) + 1;
        log::debug!("[work] 相同后台任务已存在，合并第 {ordinal} 个重复请求：{key}");
        if ordinal == 3 {
            log::warn!(
                "[work] 相同后台任务连续压入 {} 次，已合并；请检查上游重复触发：{key}",
                ordinal + 1
            );
        }
    }

    fn finish(&self, result: Result<(), String>) {
        let mut guard = self.result.lock().unwrap_or_else(|error| error.into_inner());
        if guard.is_none() {
            *guard = Some(result);
        }
        self.ready.notify_all();
    }

    /// 等结果（`timeout = None` = 无限等）；超时 / 还没有结果 → `None`。
    fn wait(&self, timeout: Option<Duration>) -> Option<Result<(), String>> {
        let mut guard = self.result.lock().unwrap_or_else(|error| error.into_inner());
        let deadline = timeout.map(|limit| Instant::now() + limit);
        while guard.is_none() {
            match deadline {
                None => {
                    guard = self
                        .ready
                        .wait(guard)
                        .unwrap_or_else(|error| error.into_inner());
                }
                Some(deadline) => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return None;
                    }
                    let (next, _) = self
                        .ready
                        .wait_timeout(guard, left)
                        .unwrap_or_else(|error| error.into_inner());
                    guard = next;
                }
            }
        }
        guard.clone()
    }

    fn wait_cancellable(&self, token: &CancelToken) -> Result<(), String> {
        let mut guard = self.result.lock().unwrap_or_else(|error| error.into_inner());
        loop {
            if let Some(result) = guard.clone() {
                return result;
            }
            if token.cancelled() {
                return Err("任务已取消".to_string());
            }
            let (next, _) = self
                .ready
                .wait_timeout(guard, Duration::from_millis(100))
                .unwrap_or_else(|error| error.into_inner());
            guard = next;
        }
    }
}

type Task = Box<dyn FnOnce(&CancelToken) -> Result<(), String> + Send + 'static>;

struct Job {
    key: String,
    priority: Priority,
    scope: WorkScope,
    token: CancelToken,
    slot: Arc<Slot>,
    task: Option<Task>,
    queued_at: Instant,
}

struct Inflight {
    slot: Arc<Slot>,
    token: CancelToken,
    priority: Priority,
    scope: WorkScope,
    interests: HashSet<WorkScope>,
    started_at: Option<Instant>,
    last_watch: Option<Instant>,
}

#[derive(Default)]
struct Inner {
    /// 每一级一条队列（`Priority as usize`）。
    queues: [VecDeque<Job>; LEVELS],
    /// key → 完成状态（排队中 / 执行中都在这里，跑完移除）。
    inflight: HashMap<String, Inflight>,
    shutdown: bool,
}

impl Inner {
    /// 取下一个任务：从最高优先级的非空队列拿；排队期间被取消的直接结算成失败。
    fn pop(&mut self) -> Option<Job> {
        for queue in &mut self.queues {
            while let Some(job) = queue.pop_front() {
                if job.token.cancelled() {
                    // 只结算**自己的**那一条：被取消的旧任务可能与同 key 的新任务共存。
                    if self
                        .inflight
                        .get(&job.key)
                        .is_some_and(|inflight| inflight.token.same(&job.token))
                        && let Some(inflight) = self.inflight.remove(&job.key)
                    {
                        log::debug!("[work] 排队任务已取消 key={} outcome=cancelled", job.key);
                        inflight.slot.finish(Err("任务已取消".to_string()));
                    }
                    continue;
                }
                if let Some(inflight) = self.inflight.get_mut(&job.key)
                    && inflight.token.same(&job.token)
                {
                    inflight.started_at = Some(Instant::now());
                }
                return Some(job);
            }
        }
        None
    }

    fn enqueue(
        &mut self,
        priority: Priority,
        scope: WorkScope,
        key: String,
        token: CancelToken,
        task: Task,
    ) -> Arc<Slot> {
        let slot = Arc::new(Slot::default());
        let queued_at = Instant::now();
        self.inflight.insert(
            key.clone(),
            Inflight {
                slot: Arc::clone(&slot),
                token: token.clone(),
                priority,
                scope,
                interests: HashSet::from([scope]),
                started_at: None,
                last_watch: None,
            },
        );
        self.queues[priority as usize].push_back(Job {
            key: key.clone(),
            priority,
            scope,
            token,
            slot: Arc::clone(&slot),
            task: Some(task),
            queued_at,
        });
        log::debug!("[work] 入队 key={key} priority={priority:?} scope={scope:?} queued={} inflight={}",
            self.queues.iter().map(VecDeque::len).sum::<usize>(), self.inflight.len());
        slot
    }

    fn slot(&self, key: &str) -> Option<Arc<Slot>> {
        self.inflight.get(key).map(|inflight| Arc::clone(&inflight.slot))
    }

    /// 同 key 的旧任务已被取消但还在收尾：释放它的等待者并腾出位置，
    /// 让新请求重新执行。旧 worker 收尾时按 token 身份判断，不会误删新条目。
    ///
    /// 不腾位的话，取消后的同 key 请求会搭在「注定返回 cancelled」的旧任务上，
    /// 退出编辑后的最终预览就会静默失败。
    fn drop_cancelled(&mut self, key: &str) -> bool {
        let cancelled = self
            .inflight
            .get(key)
            .is_some_and(|inflight| inflight.token.cancelled());
        if cancelled && let Some(old) = self.inflight.remove(key) {
            log::debug!("[work] 旧任务已取消，腾位给新请求 key={key}");
            old.slot.finish(Err("任务已取消".to_string()));
        }
        cancelled
    }
}

/// 进程级的重活队列（挂 Tauri state；`default` = 2 条工作线程）。
pub struct WorkQueue {
    inner: Arc<(Mutex<Inner>, Condvar)>,
    workers: Mutex<Vec<JoinHandle<()>>>,
    scope_tokens: Mutex<HashMap<u64, CancelToken>>,
}

impl Default for WorkQueue {
    fn default() -> Self {
        Self::new(2)
    }
}

impl std::fmt::Debug for WorkQueue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
        f.debug_struct("WorkQueue")
            .field("queued", &inner.queues.iter().map(VecDeque::len).sum::<usize>())
            .field("inflight", &inner.inflight.len())
            .finish()
    }
}

impl WorkQueue {
    /// 建队列并起工作线程（`threads` 至少 1）。
    #[must_use]
    pub fn new(threads: usize) -> Self {
        let inner = Arc::new((Mutex::new(Inner::default()), Condvar::new()));
        let mut workers = Vec::new();
        for index in 0..threads.max(1) {
            let shared = Arc::clone(&inner);
            match std::thread::Builder::new()
                .name(format!("raybend-work-{index}"))
                .spawn(move || worker_loop(&shared))
            {
                Ok(handle) => workers.push(handle),
                Err(error) => {
                    // 起不来工作线程不该让应用起不来：调用方各自的同步兜底仍在。
                    eprintln!("[work] 后台工作线程 {index} 起不来：{error}");
                }
            }
        }
        let watchdog = std::thread::Builder::new()
            .name("raybend-work-watchdog".to_string())
            .spawn({
                let shared = Arc::downgrade(&inner);
                move || watchdog_loop(shared)
            });
        if let Err(error) = watchdog {
            eprintln!("[work] 慢任务看门狗起不来：{error}");
        }
        Self {
            inner,
            workers: Mutex::new(workers),
            scope_tokens: Mutex::new(HashMap::new()),
        }
    }

    fn scope_token(&self, scope: WorkScope) -> Option<CancelToken> {
        let WorkScope::Editor(id) = scope else {
            return None;
        };
        let mut tokens = self.scope_tokens.lock().unwrap_or_else(|error| error.into_inner());
        Some(tokens.entry(id).or_default().clone())
    }

    /// **入队**（不等结果）。同一个 key 已有任务（排队或执行中）→ 不入队，返回 `None`。
    ///
    /// 任务返回的 `Result` 只写给等待者看（fire-and-forget 的失败自己记日志）。
    pub fn spawn<F>(&self, priority: Priority, key: impl Into<String>, task: F) -> Option<CancelToken>
    where
        F: FnOnce(&CancelToken) + Send + 'static,
    {
        self.spawn_scoped(priority, WorkScope::Global, key, task)
    }

    pub fn spawn_scoped<F>(
        &self,
        priority: Priority,
        scope: WorkScope,
        key: impl Into<String>,
        task: F,
    ) -> Option<CancelToken>
    where
        F: FnOnce(&CancelToken) + Send + 'static,
    {
        let scope_token = self.scope_token(scope);
        if scope_token.as_ref().is_some_and(|token| token.cancelled()) {
            return None;
        }
        let key = key.into();
        let token = CancelToken::new();
        let mut inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
        if inner.shutdown {
            return None;
        }
        // 与 cancel_scope 的「取消 token → 扫描 interests」线性化：
        // 预检查之后 scope 仍可能被取消，所以持 inner 锁时必须再查一次。
        // 否则取消扫描结束后才登记的兴趣会漏掉，旧会话任务照常执行。
        if scope_token.as_ref().is_some_and(|token| token.cancelled()) {
            return None;
        }
        inner.drop_cancelled(&key);
        if let Some(inflight) = inner.inflight.get_mut(&key) {
            inflight.interests.insert(scope);
            inflight.slot.note_duplicate(&key);
            return None;
        }
        inner.enqueue(
            priority,
            scope,
            key,
            token.clone(),
            Box::new(move |token| {
                task(token);
                Ok(())
            }),
        );
        drop(inner);
        self.inner.1.notify_one();
        Some(token)
    }

    /// **入队并等它跑完**（同 key 的第二个调用者只等，不重复跑）。
    ///
    /// # Errors
    /// 任务失败 / 任务 panic / 队列已停止时返回原因。
    pub fn run<F>(&self, priority: Priority, key: impl Into<String>, task: F) -> Result<(), String>
    where
        F: FnOnce(&CancelToken) -> Result<(), String> + Send + 'static,
    {
        self.run_scoped(priority, WorkScope::Global, key, task)
    }

    pub fn run_scoped<F>(
        &self,
        priority: Priority,
        scope: WorkScope,
        key: impl Into<String>,
        task: F,
    ) -> Result<(), String>
    where
        F: FnOnce(&CancelToken) -> Result<(), String> + Send + 'static,
    {
        let scope_token = self.scope_token(scope);
        if scope_token.as_ref().is_some_and(|token| token.cancelled()) {
            return Err("任务已取消".to_string());
        }
        let key = key.into();
        let slot = {
            let mut inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
            if inner.shutdown {
                return Err("后台队列已停止".to_string());
            }
            // 同 spawn_scoped：预检查与登记兴趣之间可能被 cancel_scope 插队，
            // 必须在同一把 inner 锁下复查，保证取消不会漏掉这条任务。
            if scope_token.as_ref().is_some_and(|token| token.cancelled()) {
                return Err("任务已取消".to_string());
            }
            inner.drop_cancelled(&key);
            if let Some(slot) = inner.slot(&key) {
                slot.note_duplicate(&key);
                if let Some(inflight) = inner.inflight.get_mut(&key) {
                    inflight.interests.insert(scope);
                }
                slot
            } else {
                let token = CancelToken::new();
                let slot = inner.enqueue(priority, scope, key, token, Box::new(task));
                drop(inner);
                self.inner.1.notify_one();
                slot
            }
        };
        if let Some(token) = scope_token {
            slot.wait_cancellable(&token)
        } else {
            slot.wait(None).unwrap_or(Err("后台任务没有结算".to_string()))
        }
    }

    /// 只**等**某个 key 的任务（不入队）。没有这个 key 的任务 → `None`（立即返回）。
    ///
    /// 定稿快照用它替代「sleep 轮询等 latest 预览」，见 `specs/editor-session-pipeline.md` §4.3。
    pub fn wait(&self, key: &str, timeout: Duration) -> Option<Result<(), String>> {
        let slot = {
            let inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
            inner.slot(key)
        }?;
        slot.wait(Some(timeout))
    }

    /// 取消某个 key 的任务：排队中的直接丢弃，执行中的由任务自己在检查点看令牌。
    ///
    /// 返回是否找到这个 key（找到 ≠ 一定停下）。
    pub fn cancel(&self, key: &str) -> bool {
        let inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
        let found = if let Some(inflight) = inner.inflight.get(key) {
            inflight.token.cancel();
            log::debug!(
                "[work] 请求取消 key={} priority={:?} running={}",
                key,
                inflight.priority,
                inflight.started_at.is_some()
            );
            true
        } else {
            false
        };
        drop(inner);
        self.inner.1.notify_all();
        found
    }

    /// 新 revision 取代同前缀旧任务。仅解除指定 scope 的兴趣；前台共享任务继续执行。
    /// 返回真正被取消（已无其它兴趣者）的任务数。
    pub fn cancel_prefix(
        &self,
        scope: WorkScope,
        prefix: &str,
        keep: Option<&str>,
    ) -> usize {
        let mut inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
        let mut cancelled = 0usize;
        for (key, inflight) in inner.inflight.iter_mut() {
            if !key.starts_with(prefix) || keep == Some(key.as_str()) {
                continue;
            }
            if !inflight.interests.remove(&scope) {
                continue;
            }
            if inflight.interests.is_empty() {
                inflight.token.cancel();
                cancelled += 1;
                log::debug!("[work] 新 revision 取消旧任务 key={key} scope={scope:?}");
            }
        }
        drop(inner);
        if cancelled > 0 { self.inner.1.notify_all(); }
        cancelled
    }

    pub fn cancel_scope(&self, scope: WorkScope) {
        let Some(scope_token) = self.scope_token(scope) else {
            return;
        };
        scope_token.cancel();
        let mut inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
        let mut cancelled = 0usize;
        let mut preserved = 0usize;
        for (key, inflight) in inner.inflight.iter_mut() {
            // 无关任务不是「被保留的共享任务」；只有真的登记过这个 scope 才计数与记日志。
            if !inflight.interests.remove(&scope) {
                continue;
            }
            if inflight.interests.is_empty() {
                inflight.token.cancel();
                cancelled += 1;
                log::debug!("[work] scope 取消任务 key={key} scope={scope:?}");
            } else {
                preserved += 1;
                log::debug!(
                    "[work] scope 解除等待但保留共享任务 key={key} scope={scope:?} interests={:?}",
                    inflight.interests
                );
            }
        }
        drop(inner);
        self.inner.1.notify_all();
        log::debug!("[work] scope 已取消 scope={scope:?} cancelled={cancelled} preserved={preserved}");
    }

    /// 队列快照（测试）：`(排队数, 在飞数)`。
    ///
    /// 2026-12-27：生产代码没有任何调用点（诊断层也没接），改成只在测试目标里存在；
    /// 要接进诊断输出时再放开。
    #[cfg(test)]
    #[must_use]
    pub fn stats(&self) -> (usize, usize) {
        let inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
        (
            inner.queues.iter().map(VecDeque::len).sum(),
            inner.inflight.len(),
        )
    }
}

impl Drop for WorkQueue {
    fn drop(&mut self) {
        let mut inner = self.inner.0.lock().unwrap_or_else(|error| error.into_inner());
        inner.shutdown = true;
        drop(inner);
        self.inner.1.notify_all();
        // **不 join**：在跑的任务可能是十几秒的整管线，退出时不该为它干等
        // （进程结束会带走这些线程；结果写不进缓存也只是下次再渲一遍）。
        if let Ok(mut workers) = self.workers.lock() {
            workers.clear();
        }
    }
}

fn watchdog_loop(shared: Weak<(Mutex<Inner>, Condvar)>) {
    loop {
        std::thread::sleep(Duration::from_secs(1));
        let Some(shared) = shared.upgrade() else {
            return;
        };
        let now = Instant::now();
        let events = {
            let mut inner = shared.0.lock().unwrap_or_else(|error| error.into_inner());
            if inner.shutdown {
                return;
            }
            let queued = inner.queues.iter().map(VecDeque::len).sum::<usize>();
            let inflight_count = inner.inflight.len();
            inner
                .inflight
                .iter_mut()
                .filter_map(|(key, inflight)| {
                    let started = inflight.started_at?;
                    let elapsed = started.elapsed();
                    let error = if elapsed >= Duration::from_secs(15) {
                        inflight.last_watch.is_none_or(|last| {
                            last.elapsed() >= Duration::from_secs(15)
                        })
                    } else {
                        false
                    };
                    let warn = !error
                        && elapsed >= Duration::from_secs(5)
                        && inflight.last_watch.is_none();
                    if !error && !warn {
                        return None;
                    }
                    inflight.last_watch = Some(now);
                    Some((
                        key.clone(),
                        inflight.priority,
                        inflight.scope,
                        elapsed.as_millis(),
                        error,
                        queued,
                        inflight_count,
                    ))
                })
                .collect::<Vec<_>>()
        };
        drop(shared);
        for (key, priority, scope, elapsed_ms, error, queued, inflight) in events {
            if error {
                log::error!(
                    "[work] 慢任务仍未结算 key={key} priority={priority:?} scope={scope:?} running={elapsed_ms}ms queued={queued} inflight={inflight}"
                );
            } else {
                log::warn!(
                    "[work] 任务执行超过 5s key={key} priority={priority:?} scope={scope:?} running={elapsed_ms}ms queued={queued} inflight={inflight}"
                );
            }
        }
    }
}

fn worker_loop(shared: &Arc<(Mutex<Inner>, Condvar)>) {
    ON_WORKER.with(|flag| flag.set(true));
    loop {
        let job = {
            let mut inner = shared.0.lock().unwrap_or_else(|error| error.into_inner());
            loop {
                if inner.shutdown {
                    return;
                }
                if let Some(job) = inner.pop() {
                    break job;
                }
                inner = shared
                    .1
                    .wait(inner)
                    .unwrap_or_else(|error| error.into_inner());
            }
        };
        let (key, priority, scope, queued_at, token, slot, task) = (
            job.key,
            job.priority,
            job.scope,
            job.queued_at,
            job.token,
            job.slot,
            job.task,
        );
        let started = Instant::now();
        log::debug!(
            "[work] 开始 key={} priority={:?} scope={:?} queue_wait={}ms",
            key,
            priority,
            scope,
            queued_at.elapsed().as_millis()
        );
        let result = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            match task {
                Some(task) => task(&token),
                None => Ok(()),
            }
        })) {
            Ok(result) => result,
            // panic 已经有人捕获过（任务内部常见）；这里兜底并把失败传给等待者
            Err(payload) => Err(format!("后台任务 panic：{}", panic_text(&payload))),
        };
        // 只结算**自己的**那一条：同 key 可能已经被新请求重置（旧的已取消任务
        // 收尾时不能把新条目从 inflight 里删掉，否则新请求的等待者永远不醒）。
        let owned = {
            let mut inner = shared.0.lock().unwrap_or_else(|error| error.into_inner());
            if inner
                .inflight
                .get(&key)
                .is_some_and(|inflight| inflight.token.same(&token))
            {
                inner.inflight.remove(&key).map(|inflight| inflight.slot)
            } else {
                None
            }
        };
        log::debug!(
            "[work] 完成 key={} priority={:?} scope={:?} run={}ms outcome={}",
            key,
            priority,
            scope,
            started.elapsed().as_millis(),
            if result.is_ok() { "ok" } else { "failed" }
        );
        let slot = owned.unwrap_or(slot);
        slot.finish(result);
    }
}

/// panic 载荷 → 一句话（与 `editor::panic_message` 同一形状；这里是为了不跨模块引私有函数）。
fn panic_text(payload: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(text) = payload.downcast_ref::<&str>() {
        (*text).to_string()
    } else if let Some(text) = payload.downcast_ref::<String>() {
        text.clone()
    } else {
        "未知 panic".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// 等一个条件成立（有上限，避免测试挂死）。
    fn wait_until(mut condition: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(Instant::now() < deadline, "等待条件超时");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn same_key_runs_once_and_the_second_caller_waits_for_it() {
        let queue = Arc::new(WorkQueue::new(1));
        let runs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (started, started_rx) = mpsc::channel::<()>();
        let (release, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));

        let first = {
            let queue = Arc::clone(&queue);
            let runs = Arc::clone(&runs);
            let release_rx = Arc::clone(&release_rx);
            std::thread::spawn(move || {
                queue.run(Priority::Warm, "preview:1", move |_| {
                    runs.fetch_add(1, Ordering::SeqCst);
                    let _ = started.send(());
                    let _ = release_rx.lock().unwrap().recv_timeout(Duration::from_secs(3));
                    Ok(())
                })
            })
        };
        started_rx.recv_timeout(Duration::from_secs(3)).expect("第一个任务要开跑");

        // 第二个调用者（同 key）：不许再跑一遍，等第一个放行后拿到同一个结果
        let second = {
            let queue = Arc::clone(&queue);
            let runs = Arc::clone(&runs);
            std::thread::spawn(move || queue.run(Priority::Warm, "preview:1", move |_| {
                runs.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }))
        };
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(runs.load(Ordering::SeqCst), 1, "同 key 只跑一次");
        let _ = release.send(());
        assert!(first.join().unwrap().is_ok());
        assert!(second.join().unwrap().is_ok());
        assert_eq!(runs.load(Ordering::SeqCst), 1, "等待者不重复执行");
        // 跑完之后 key 释放：再来一次会重新跑
        let rerun = Arc::clone(&runs);
        assert!(
            queue
                .run(Priority::Warm, "preview:1", move |_| {
                    rerun.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })
                .is_ok()
        );
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn batch_queue_is_entered_by_a_higher_priority_task() {
        let queue = Arc::new(WorkQueue::new(1));
        let order: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
        let (started, started_rx) = mpsc::channel::<()>();
        let (release, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));

        let record = |name: &'static str, order: &Arc<Mutex<Vec<&'static str>>>| {
            let order = Arc::clone(order);
            move |_: &CancelToken| {
                order.lock().unwrap().push(name);
            }
        };

        // 先占住唯一的工作线程
        let _ = queue.spawn(Priority::Batch, "block", {
            let release_rx = Arc::clone(&release_rx);
            move |_| {
                let _ = started.send(());
                let _ = release_rx.lock().unwrap().recv_timeout(Duration::from_secs(3));
            }
        });
        started_rx.recv_timeout(Duration::from_secs(3)).expect("占位任务要开跑");
        // 批量排满
        let _ = queue.spawn(Priority::Batch, "b1", record("b1", &order));
        let _ = queue.spawn(Priority::Batch, "b2", record("b2", &order));
        // 高优先插队
        let _ = queue.spawn(Priority::Warm, "w1", record("w1", &order));
        assert_eq!(queue.stats().0, 3);
        let _ = release.send(());
        wait_until(|| order.lock().unwrap().len() == 3);
        assert_eq!(
            *order.lock().unwrap(),
            vec!["w1", "b1", "b2"],
            "高优先任务必须插到批量前面"
        );
    }

    #[test]
    fn spawn_dedupes_the_same_key_while_it_is_queued() {
        let queue = Arc::new(WorkQueue::new(1));
        let runs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (started, started_rx) = mpsc::channel::<()>();
        let (release, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        queue.spawn(Priority::Batch, "key", {
            let release_rx = Arc::clone(&release_rx);
            move |_| {
                let _ = started.send(());
                let _ = release_rx.lock().unwrap().recv_timeout(Duration::from_secs(3));
            }
        });
        let token = {
            let runs = Arc::clone(&runs);
            queue.spawn(Priority::Batch, "key", move |_| {
                runs.fetch_add(1, Ordering::SeqCst);
            })
        };
        started_rx.recv_timeout(Duration::from_secs(3)).expect("任务要开跑");
        let _ = release.send(());
        wait_until(|| queue.stats() == (0, 0));
        assert_eq!(runs.load(Ordering::SeqCst), 0, "同 key 的第二个 spawn 必须被丢掉");
        assert!(token.is_none(), "同 key 的第二个 spawn 返回 None（没入队）");
    }

    #[test]
    fn cancelling_a_queued_task_releases_its_waiters() {
        let queue = Arc::new(WorkQueue::new(1));
        let (started, started_rx) = mpsc::channel::<()>();
        let (release, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let _ = queue.spawn(Priority::Batch, "block", {
            let release_rx = Arc::clone(&release_rx);
            move |_| {
                let _ = started.send(());
                let _ = release_rx.lock().unwrap().recv_timeout(Duration::from_secs(3));
            }
        });
        started_rx.recv_timeout(Duration::from_secs(3)).expect("占位任务要开跑");
        let waiter = {
            let queue = Arc::clone(&queue);
            std::thread::spawn(move || queue.run(Priority::Batch, "victim", |_| Ok(())))
        };
        wait_until(|| queue.stats().0 == 1);
        assert!(queue.cancel("victim"));
        assert_eq!(
            waiter.join().unwrap(),
            Err("任务已取消".to_string()),
            "被取消的任务要让等待者拿到结论"
        );
        let _ = release.send(());
    }

    #[test]
    fn cancelling_a_running_task_releases_its_waiters_after_the_checkpoint() {
        let queue = WorkQueue::new(1);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        queue.spawn(Priority::Batch, "running", move |token| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            assert!(token.cancelled());
            done_tx.send(()).unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(3)).expect("任务开始");
        assert!(queue.cancel("running"));
        release_tx.send(()).unwrap();
        done_rx.recv_timeout(Duration::from_secs(3)).expect("取消检查点");
        wait_until(|| {
            let (queued, inflight) = queue.stats();
            queued == 0 && inflight == 0
        });
    }

    #[test]
    fn cancelling_editor_scope_preserves_shared_work() {
        let queue = WorkQueue::new(1);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        queue.spawn_scoped(Priority::Warm, WorkScope::Editor(7), "shared", move |token| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            assert!(!token.cancelled(), "另一个作用域仍需要这份执行");
        });
        entered_rx.recv_timeout(Duration::from_secs(3)).expect("后台开始");
        std::thread::scope(|scope| {
            let waiter = scope.spawn(|| {
                queue.run_scoped(Priority::Batch, WorkScope::Global, "shared", |_| Ok(()))
            });
            wait_until(|| {
                queue.inner.0.lock().unwrap()
                    .inflight.get("shared")
                    .is_some_and(|inflight| inflight.interests.contains(&WorkScope::Global))
            });
            queue.cancel_scope(WorkScope::Editor(7));
            release_tx.send(()).unwrap();
            assert_eq!(waiter.join().expect("等待线程"), Ok(()));
        });
    }

    #[test]
    fn cancelling_scope_releases_waiter_and_marks_orphaned_task() {
        let queue = WorkQueue::new(1);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        queue.spawn_scoped(Priority::Warm, WorkScope::Editor(9), "orphan", move |token| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            assert!(token.cancelled());
            done_tx.send(()).unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(3)).expect("后台开始");
        std::thread::scope(|scope| {
            let waiter = scope.spawn(|| {
                queue.run_scoped(Priority::Warm, WorkScope::Editor(9), "orphan", |_| Ok(()))
            });
            wait_until(|| {
                queue.inner.0.lock().unwrap()
                    .inflight.get("orphan")
                    .is_some_and(|inflight| inflight.interests.contains(&WorkScope::Editor(9)))
            });
            queue.cancel_scope(WorkScope::Editor(9));
            assert!(waiter.join().expect("等待线程").is_err());
            release_tx.send(()).unwrap();
            done_rx.recv_timeout(Duration::from_secs(3)).expect("取消检查点");
        });
    }

    #[test]
    fn concurrent_scope_cancel_cannot_miss_an_enqueue() {
        let queue = WorkQueue::new(1);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        queue.spawn(Priority::Batch, "block-scope-race", move |_| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(3)).expect("阻塞任务开始");
        for id in 0..128_u64 {
            let scope = WorkScope::Editor(10_000 + id);
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
            let queue = &queue;
            std::thread::scope(|threads| {
                let enqueue_barrier = std::sync::Arc::clone(&barrier);
                let enqueue = threads.spawn(move || {
                    enqueue_barrier.wait();
                    queue.spawn_scoped(Priority::Warm, scope, format!("race-{id}"), |_| {})
                });
                let cancel_barrier = std::sync::Arc::clone(&barrier);
                let cancel = threads.spawn(move || {
                    cancel_barrier.wait();
                    queue.cancel_scope(scope);
                });
                let token = enqueue.join().expect("入队线程");
                cancel.join().expect("取消线程");
                if let Some(token) = token {
                    assert!(
                        token.cancelled(),
                        "入队发生在取消前就必须被扫描到；取消后入队则不应返回 token"
                    );
                }
            });
        }
        release_tx.send(()).unwrap();
        wait_until(|| {
            let (queued, inflight) = queue.stats();
            queued == 0 && inflight == 0
        });
    }

    /// 被取消的旧任务还占着 key 时，同 key 的新请求必须**重新执行**，
    /// 不能搭上那份注定返回 cancelled 的旧任务（退出编辑后立刻补最终预览就是这个时序）。
    #[test]
    fn a_new_request_replaces_a_cancelled_inflight_job() {
        let queue = WorkQueue::new(1);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        queue.spawn_scoped(Priority::Warm, WorkScope::Editor(11), "latest", move |token| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            assert!(token.cancelled(), "旧任务应当被取消");
            done_tx.send(()).unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(3)).expect("后台开始");
        queue.cancel_scope(WorkScope::Editor(11));
        // 旧任务还卡在收尾里（单 worker），新请求已经到来。
        let (ran_tx, ran_rx) = mpsc::channel();
        std::thread::scope(|scope| {
            let rerun = scope.spawn(|| {
                queue.run(Priority::Batch, "latest", move |_| {
                    ran_tx.send(()).unwrap();
                    Ok(())
                })
            });
            release_tx.send(()).unwrap();
            assert_eq!(rerun.join().expect("新请求"), Ok(()), "新请求不应搭上被取消的旧任务");
        });
        ran_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("同 key 的新请求必须真的重新执行");
        done_rx.recv_timeout(Duration::from_secs(3)).expect("旧任务收尾");
        wait_until(|| {
            let (queued, inflight) = queue.stats();
            queued == 0 && inflight == 0
        });
    }

    #[test]
    fn prefix_supersede_cancels_only_old_revisions() {
        let queue = WorkQueue::new(1);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        queue.spawn(Priority::Batch, "block-prefix", move |_| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(3)).expect("阻塞任务开始");
        let old = queue.spawn_scoped(
            Priority::Warm,
            WorkScope::Editor(12),
            "latest-preview:r:7:old",
            |_| {},
        ).expect("旧 revision 入队");
        let latest = queue.spawn_scoped(
            Priority::Warm,
            WorkScope::Editor(12),
            "latest-preview:r:7:new",
            |_| {},
        ).expect("新 revision 入队");
        let other = queue.spawn_scoped(
            Priority::Warm,
            WorkScope::Editor(12),
            "latest-preview:r:8:other",
            |_| {},
        ).expect("其它资产入队");
        assert_eq!(
            queue.cancel_prefix(WorkScope::Editor(12), "latest-preview:r:7:", Some("latest-preview:r:7:new")),
            1,
        );
        assert!(old.cancelled());
        assert!(!latest.cancelled());
        assert!(!other.cancelled());
        release_tx.send(()).unwrap();
        wait_until(|| {
            let (queued, inflight) = queue.stats();
            queued == 0 && inflight == 0
        });
    }

    #[test]
    fn wait_only_waits_for_an_existing_key() {
        let queue = WorkQueue::new(1);
        assert!(queue.wait("nope", Duration::from_millis(10)).is_none());
        let queue = Arc::new(queue);
        let (release, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let waiter = {
            let queue = Arc::clone(&queue);
            std::thread::spawn(move || queue.wait("k", Duration::from_secs(3)))
        };
        // 先把任务挂上（wait 可能在任务结算前就查到）
        let _ = queue.spawn(Priority::Warm, "k", move |_| {
            let _ = release_rx.lock().unwrap().recv_timeout(Duration::from_secs(3));
        });
        std::thread::sleep(Duration::from_millis(30));
        let _ = release.send(());
        // waiter 可能在任务结算后查到 key 已移除（None），也可能等到结果（Some(Ok)）——
        // 两者都是「没有轮询、立刻返回」；不许出现超时。
        let result = waiter.join().unwrap();
        assert!(matches!(result, None | Some(Ok(()))), "不许超时：{result:?}");
    }

    #[test]
    fn prefix_supersede_preserves_shared_scope_waiters() {
        let queue = WorkQueue::new(1);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        queue.spawn(Priority::Batch, "block-shared", move |_| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(3)).expect("阻塞任务开始");
        let old = queue.spawn_scoped(
            Priority::Warm,
            WorkScope::Editor(13),
            "latest-preview:r:8:old",
            |_| {},
        ).expect("旧 revision 入队");
        assert!(queue.spawn_scoped(
            Priority::Warm,
            WorkScope::Global,
            "latest-preview:r:8:old",
            |_| {},
        ).is_none(), "Global 共享同一旧 key");
        let latest = queue.spawn_scoped(
            Priority::Warm,
            WorkScope::Editor(13),
            "latest-preview:r:8:new",
            |_| {},
        ).expect("新 revision 入队");
        assert_eq!(
            queue.cancel_prefix(
                WorkScope::Editor(13),
                "latest-preview:r:8:",
                Some("latest-preview:r:8:new"),
            ),
            0,
            "仍有 Global 等待的旧任务不得取消",
        );
        assert!(!old.cancelled(), "共享任务必须留给 Global 等待者");
        assert!(!latest.cancelled());
        release_tx.send(()).unwrap();
        wait_until(|| {
            let (queued, inflight) = queue.stats();
            queued == 0 && inflight == 0
        });
    }

    #[test]
    fn old_and_new_latest_stacks_have_distinct_variants() {
        let mut edited = raybend::store::develop::DevelopStack::default();
        edited.params.insert("exposure".into(), 0.5);
        let old = crate::develop::latest_variant(&edited).unwrap();
        let new = crate::develop::latest_variant(&raybend::store::develop::DevelopStack::default()).unwrap();
        assert_ne!(old, new, "旧/新栈的缓存 variant 不同，不会互相覆盖");
        assert!(old.starts_with("latest-") && new.starts_with("latest-"));
    }

}
