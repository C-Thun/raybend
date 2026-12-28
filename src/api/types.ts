/**
 * Rust 侧 IPC 结构的 **TS 镜像**（`specs/M1-5.md` §3.1 的「手写镜像」决定）。
 *
 * 约定（**改这里必须同时改 Rust 侧**）：
 *   - 字段名与 Rust 的 `#[serde(rename_all = "camelCase")]` 输出**逐字一致**；
 *   - Rust 的 `Option<T>` 序列化成 `null`（**不是**缺席的键），所以这里写 `| null`
 *     而不是 `?:`——「字段不存在」和「字段是空」在界面上是两件事；
 *   - 这些类型只描述**传输形状**。界面上要用的形状（如 `ExifData` 的 `exposureSeconds`）
 *     由各自的 feature 负责转换，避免把「怎么显示」塞进传输层。
 *
 * 防漂移：`src/api/dto-contract.json` 是两侧共用的键名清单 ——
 * `dto-contract.test.ts`（TS）与 `src-tauri/src/contract.rs`（Rust）都对着它断言，
 * 谁改了字段名而没同步，就有一侧先红。
 */

export type { SystemPreferencesSnapshot } from "../lib/system-preferences.ts";

/** 来源类型（`raybend::store::volumes::VolumeKind::code`） */
export type VolumeKind =
  | "local"
  | "removable"
  | "optical"
  | "network"
  | "cloud"
  | "unknown";

/** 媒体大类（`raybend::media::kind::MediaKind`） */
export type MediaKind = "raw" | "image" | "other";

/** 拍摄时间的来源（`raybend::media::exif::TakenAtSource`） */
export type TakenAtSource = "exif" | "filename" | "file_created" | "file_mtime" | "sibling";

/** 缩略图尺度（`raybend::thumbnail::render::SizeClass`） */
/**
 * 缩略图尺度档（与 Rust 的 `thumbnail::SizeClass` 一一对应）。
 * `grid` = 缩略图 384 —— 网格 tiles 与**所有**胶片带共用这一档（192 那一档 2026-10-11 取消）；
 * `screen` = 1920，看图载入期间的占位（`specs/thumbnail-tiers-and-import-memory.md`）。
 */
export type ThumbSize = "grid";

/** 最近导入过的一个目录（`store::recent::RecentDir`）。 */
export interface RecentDir {
  path: string;
  includeSubdirs: boolean;
  usedAt: number;
  useCount: number;
}

/** 一个可选来源（驱动器 / 挂载点）。 */
export interface Volume {
  path: string;
  kind: VolumeKind;
  /** 中文名（提示文案用；界面文案仍走 i18n，这里只用于排错与 tooltip 兜底）。 */
  kindLabel: string;
}

/** 目录树里的一层子目录。 */
export interface DirEntry {
  name: string;
  path: string;
  /**
   * 它里面还有没有会显示出来的子目录 —— 后端**多扫一层**带回来的（人类 2026-09-19 定）。
   * 以前前端只能保守地「没读过就先画箭头」，点开才发现是空的，属于误导。
   */
  hasChildren: boolean;
}

/** 中列里的一张照片。 */
/**
 * 前端交给 Rust 的「这个文件现在是什么样」（来自它已经拿到的目录清单，
 * 所以后端不需要再 read_dir 一次）。`dir_meta_ensure` 的入参。
 */
export interface MetaFile {
  /** 目录内的相对名（非递归扫描下就是文件名） */
  relative: string;
  fileSize: number;
  mtimeMs: number;
}

/**
 * 一张照片的展示用元信息。
 *
 * `width` / `height` **已经应用过 EXIF 方向** —— 竖拍照片在这里就是 `width < height`。
 * `0` 表示「读不出尺寸」（罕见格式 / 坏文件），界面按默认比例占位。
 */
export interface PhotoMeta {
  relative: string;
  width: number;
  height: number;
  /** 原始 EXIF 方向（1..8） */
  orientation: number;
  /**
   * 拍摄时间（Unix 毫秒）+ 来源 + 时区偏移。
   *
   * 它**跟着同一次读头一起回来**（`specs/source-time-inline.md`）——以前是一条单独的
   * `source_times` 命令，一次读整目录、真机上 6 秒，把整条 IPC 和界面都按住了。
   * `null` = 这张读不出来（界面上归「未知时间」）。
   */
  takenAtMs: number | null;
  takenAtSource: TakenAtSource | null;
  takenAtOffsetMin: number | null;
}

export interface SourceItem {
  path: string;
  fileName: string;
  /** 小写扩展名（不含点）；无扩展名时 `null`。 */
  ext: string | null;
  kind: MediaKind;
  sizeBytes: number;
  /** 文件修改时间（Unix 毫秒）。 */
  mtimeMs: number | null;
  /**
   * **快速兜底**的拍摄时间：文件名 → **创建时间** → mtime（崔总 2026-10-11：
   * 从卡上直接读时创建时间就是拍照时间）。真相**跟着出图那一次读**回来
   *（`specs/source-time-inline.md`），界面只查缓存、不另读文件。
   */
  takenAtMs: number | null;
  takenAtSource: TakenAtSource | null;
  /**
   * 拍摄时间的时区偏移（分钟，东八区 = 480）。
   * `null` = 相机没写时区，`takenAtMs` 是「墙上时间当 UTC」（M1-3 的口径）——
   * 显示与分组都要按 **UTC** 处理，才对得上相机里的数字。
   */
  takenAtOffsetMin: number | null;
}

/** 一次目录列取的结果。 */
export interface SourceScan {
  root: string;
  items: SourceItem[];
  /** 跳过的文件/目录数（隐藏、垃圾、侧车、非照片）。 */
  skipped: number;
  /** 读不了的位置（权限等）——不是致命错误。 */
  problems: string[];
  elapsedMs: number;
}

/** 照片计数（喂「已选择 N 张照片」）。 */
export interface PhotoCount {
  photos: number;
  skipped: number;
  /** 扫描是否被中止（为真时 `photos` 是**下界**）。 */
  truncated: boolean;
}

/** 一条原始 EXIF/TIFF 标签（仅选中的文件按需读取）。 */
export interface ExifTag { ifd: string; tag: string; value: string; }

/** 一个文件的 EXIF（flowbar 使用精选字段；信息面板使用全部标签）。 */
export interface FileExif {
  tags: ExifTag[];
  cameraMake: string | null;
  cameraModel: string | null;
  lens: string | null;
  software: string | null;
  gpsLat: number | null;
  gpsLon: number | null;
  datetimeRaw: string | null;
  focalMm: number | null;
  fNumber: number | null;
  /** 快门时间（**毫秒**；界面自己换算成 `1/125s` 这种写法）。 */
  exposureMs: number | null;
  /** 曝光补偿（EV，负值 = 减光）；编辑右栏「与调节相关」那组要用。 */
  exposureBiasEv: number | null;
  iso: number | null;
  width: number | null;
  height: number | null;
  orientation: number | null;
  takenAtMs: number | null;
  takenAtSource: TakenAtSource | null;
  takenAtOffsetMin: number | null;
  ext: string | null;
  kind: MediaKind;
}

/** 库的一条登记路径。 */
export interface RepositoryPath {
  path: string;
  /** `online` / `offline` / `unknown`。 */
  status: string;
  lastSeenAt: number | null;
}

export type RepositoryAvailability = "unknown" | "checking" | "online" | "offline" | "unavailable" | "releasing" | "released";
export type RepositoryUnavailableReason = "multiple_locations" | "identity_mismatch" | "access_denied" | "read_only" | "catalog_invalid" | "io_failure" | "storage_full" | "connection_lost" | "schema_too_new" | "migration_failed" | "timeout" | "unsupported_location" | "busy";
export interface RepositoryLocationError {
  code: RepositoryUnavailableReason | "invalid_path" | "active_location" | "not_found";
}
export interface RepositoryConnection {
  repositoryId: string;
  state: RepositoryAvailability;
  reason: RepositoryUnavailableReason | null;
  root: string | null;
  generation: string;
  revision: string;
  observedAt: number;
}

/** 一个库（右列的库卡片）。 */
export interface RepositoryView {
  /** 生产 IPC 必带；旧测试/浏览器样本允许省略。online 由此派生。 */
  connection?: RepositoryConnection;
  id: string;
  name: string;
  importTemplate: string | null;
  createdAt: number;
  lastOpenedAt: number | null;
  online: boolean;
  /** 在线时的库根目录。 */
  root: string | null;
  /** 卡片上显示哪条路径：在线 = 库根，离线 = 上次已知路径。 */
  displayPath: string;
  paths: RepositoryPath[];
  /**
   * **相片数量**（不含 `_RAW/` 里的文件）。
   *
   * **`null` 不等于 0**：还没数过时是 `null`，界面显示「—」。
   * 口径与来源见 `.agents/memory/DESIGN.md`：由 `app.db` 的 `directories` 表汇总而来。
   */
  photosCount: number | null;
  /** **图片数量**（含 `_RAW/` 里的文件）—— 库卡片上不显示，齿轮弹窗里显示。 */
  imagesCount: number | null;
  /** 探测过几条路径（离线时给「已试过 N 处」的提示）。 */
  triedPaths: number;
}

/** 建库探测的结果种类。 */
export type RootProbeKind = "notDirectory" | "empty" | "existing" | "broken";

/** 建库弹窗在按下确认前看到的东西。 */
export interface RepositoryProbe {
  kind: RootProbeKind;
  /** 目录里已有库时的库名。 */
  name: string | null;
  repositoryId: string | null;
  /** 这个 ID 是否**已经登记过** —— 是的话这次操作是「给已有的库加一条路径」。 */
  registered: boolean;
  /** `broken` 时的原因（给用户看）。 */
  message: string | null;
}

/** 标签词典的计数/上限/未使用数（`tag_stats`）。 */
export interface TagStats {
  total: number;
  limit: number;
  unused: number;
}

/** `thumb_cache_stats` 的返回（当前库的小图缓存统计）。 */
export interface ThumbCacheStats {
  entries: number;
  bytes: number;
  pinned: number;
  bySize: Array<[string, number, number]>;
}

/* ══════════════════════════════════════════════════════════════
 * 导入执行与进度（M1-6）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 导入阶段。**扫描与规划没有总数**，所以那两段的百分比是 `null`
 * （界面用不确定进度条，而不是编一个数字）。
 */
export type ImportStage = "scan" | "plan" | "import" | "thumbs" | "done";

/** 整批状态。`cancelled` / `done` / `failed` 是终态。 */
export type ImportState =
  | "waiting"
  | "running"
  | "pausing"
  | "paused"
  | "cancelling"
  | "cancelled"
  | "done"
  | "failed";

/** 正在处理的文件（「它没卡住」这件事靠它证明）。 */
export interface ImportCurrentItem {
  source: string;
  target: string | null;
}

/** 一条错误（失败；跳过不算错误，另有计数）。 */
export interface ImportError {
  source: string;
  target: string | null;
  reason: string;
  /** `failed` / `skipped`。 */
  status: string;
}

/** 一个源目录（一个 run）的进度。 */
export interface ImportRunProgress {
  runId: number;
  sourceRoot: string;
  stage: ImportStage;
  state: ImportState;
  /** 扫描/读元数据阶段就在涨。 */
  scanned: number;
  /** 要处理的条目总数（规划完才知道；之前是 0）。 */
  total: number;
  done: number;
  imported: number;
  skipped: number;
  /** 跳过里有多少是「已在库中」。 */
  duplicates: number;
  failed: number;
  bytes: number;
  current: ImportCurrentItem | null;
  note: string | null;
}

/** 整批快照（`import://progress` 事件的载荷、`import_status` 的返回）。 */
export interface ImportBatchProgress {
  batchId: string;
  stage: ImportStage;
  state: ImportState;
  /** 每个源目录一条。 */
  runs: ImportRunProgress[];
  /** 正在跑第几个（`[2/3]` 那种提示用它）。 */
  currentRun: number | null;
  total: number;
  done: number;
  imported: number;
  skipped: number;
  duplicates: number;
  failed: number;
  bytes: number;
  /** 错误清单（只留尾巴，最多 200 条）。 */
  errors: ImportError[];
  /** 错误总数（清单被截断了也知道有多少）。 */
  errorsTotal: number;
  freeBytes: number | null;
  startedAt: number;
  finishedAt: number | null;
}

/** 开工前的预检结果。 */
export interface ImportPrecheck {
  totalBytes: number;
  freeBytes: number | null;
  /** 目标卷空间偏紧（界面该问一句再开工）。 */
  tight: boolean;
  /** 判断里用的「需要多少」（含 5% 余量）。 */
  neededBytes: number;
}

/** 这批要跑哪些源目录（`runId` 在该目录真的开始时才分配）。 */
export interface ImportPlannedRun {
  index: number;
  sourceRoot: string;
}

/** `import_start` 的结果。 */
export interface ImportStart {
  batchId: string;
  runs: ImportPlannedRun[];
}

/* ══════════════════════════════════════════════════════════════
 * 库设置（导入模版）
 * ══════════════════════════════════════════════════════════════ */

/** 一个库当前设置（M1 里只有导入模版）。 */
export interface RepositorySettings {
  repositoryId: string;
  importTemplate: string;
}

/** 模版预览：几张示例照片按这个模版会落到哪。 */
export interface TemplatePreview {
  ok: boolean;
  error: string | null;
  /** 能用但值得提醒（例如不认识的变量）。 */
  warnings: string[];
  paths: string[];
}

/** 上次被中断的导入（应用重启后提示「可继续」）。 */
export interface InterruptedRun {
  runId: number;
  sourceRoot: string;
  template: string;
  startedAt: number;
  imported: number;
  skipped: number;
  failed: number;
}


/* ══════════════════════════════════════════════════════════════
 * 浏览（M2-W1）：查询、标记、撤销、旗标、删除
 * ══════════════════════════════════════════════════════════════ */

/** 网格里的一张照片（`src-tauri/src/browse.rs` 的 `AssetItem`）。 */
export interface AssetItem {
  id: number;
  relPath: string;
  fileName: string;
  ext: string;
  isRaw: boolean;
  /**
   * 这个资产**还有没有 RAW**（不管展示的是哪个文件）。
   *
   * 三种 tile 形态（人类 2026-09-19）：只有位图 / 只有 RAW / 位图 + RAW；
   * 第三种下面写 `+RAW`（位图是 SOOC，编辑落在 RAW 上），与「只有 RAW」的 `RAW` 分开。
   */
  hasRaw: boolean;
  /**
   * 右栏「文件基础信息 / 地理信息」里那几项。
   *
   * `author` / `description` / `country` / `provinceState` / `city` / `sublocation`
   * 是**人写的**（右栏可编辑）；`gpsLat` / `gpsLon` 是从文件读的（EXIF）。
   */
  author: string | null;
  description: string | null;
  gpsLat: number | null;
  gpsLon: number | null;
  country: string | null;
  provinceState: string | null;
  city: string | null;
  sublocation: string | null;
  /** 创建日期（毫秒；文件系统没有出生时间时退回修改时间） */
  createdMs: number | null;
  takenAt: number | null;
  /** 拍摄时间用的时区偏移（分钟）；`null` = 相机没写，按 UTC 看。 */
  takenAtOffsetMin: number | null;
  rating: number;
  /** 回收站里的原位置（`recycled_from`；不在回收站时为 `null`）—— 右列「原位置」用。 */
  recycledFrom: string | null;
  colorLabel: string | null;
  likeState: string | null;
  lockLevel: number;
  cameraMake: string | null;
  cameraModel: string | null;
  lens: string | null;
  focalMm: number | null;
  fNumber: number | null;
  exposureMs: number | null;
  iso: number | null;
  width: number | null;
  height: number | null;
  /**
   * RAW 文件的**展示尺寸**（无 RAW → `null`）—— 切到 `RAW` 变体时界面按它布局。
   * 与 `width/height`（基准文件的展示尺寸）同源：都是库里存好的值，毫秒级可得。
   */
  rawWidth: number | null;
  rawHeight: number | null;
  /**
   * latest（当前编辑结果）的**输出尺寸**（无编辑栈 → `null`）。
   * tiles 比例与看图初值用它；没有就回退 `width/height`。
   * 老库的栈列还没回填时，后端读侧会按栈**现算**填上（零 I/O）——
   * 于是这里拿到的一律是「这个变体多大」，不会是未裁切的基准画面。
   * 详见 `specs/display-size-source.md` 与 `src/lib/display-size.ts`。
   */
  latestWidth: number | null;
  latestHeight: number | null;
  /**
   * latest 的**来源基底**（`"raw"` / `"sooc"`；无编辑栈 → `null`）。
   *
   * flowinfo 的「文件类型」随显示变体走（崔总 2026-10-11 定）：latest 看它，
   * 定稿看 `Issue.sourceBase` —— 唯一读口 `lib/display-size.ts::sourceBaseOf`。
   */
  latestSourceBase: string | null;
  orientation: number | null;
  sizeBytes: number | null;
  missing: boolean;
  /**
   * 命名定稿数（0–100；SOOC / RAW / latest 不计入）。
   * tile 左下角：≥1 时显示定稿图标（扇形卡片）+ 这个数字。
   */
  issueCount: number;
  /**
   * 编辑过（编辑栈与原始源不同，判据在后端 `DevelopStack::is_empty`）。
   * tile 左下角：没有定稿但编辑过时显示编辑图标（毛笔）。
   */
  edited: boolean;
}

/** 一页结果。 */
export interface BrowseWindow {
  total: number;
  offset: number;
  items: AssetItem[];
}

/** 时间线上的一项。 */
export interface TimelineEntry {
  id: number;
  /**
   * 库内相对路径。
   *
   * 它是**给片内排序用的**：同一时间段内按文件名自然序排（`P1000019.JPG` 与
   * `P1000019.RW2` 会挨着），而自然序算不了 SQL（字符串比较下 `P1000019` 反而在
   * `P1000020` 之后），所以路径得跟到前端来排。
   */
  relPath: string;
  takenAt: number | null;
}

/** 时间线（分组与键盘导航的确定顺序）。 */
export interface BrowseTimeline {
  total: number;
  entries: TimelineEntry[];
}

/** 一个取值有几张。 */
export interface FacetCount {
  /** 评分 / 锁是数字的字符串形式；色标 / 喜欢是名字；`null` = 无值。 */
  value: string | null;
  count: number;
}

/** 筛选面板要的分布。 */
export interface BrowseFacets {
  ratings: FacetCount[];
  colors: FacetCount[];
  likes: FacetCount[];
  locks: FacetCount[];
}

/** 一组照片当前的标记（三态控件显示谁的值）。 */
export interface MarkingItem {
  id: number;
  rating: number;
  colorLabel: string | null;
  likeState: string | null;
  lockLevel: number;
  /**
   * 这张照片身上的**标签 id**（升序）。
   *
   * 名字不在这里：标签词典是**全局**的（`app.db`），而标记来自某个库的 catalog。
   * 前端手上有一份词典（标签弹窗本来就要用），拿 id 去查名字即可。
   */
  tagIds: number[];
}

/** 建议输入的候选：某个文字字段在库里已有的一个取值（`browse_text_values`）。 */
export interface TextValueCount {
  value: string;
  /** 库里有多少张照片用了这个值（下拉里用来排顺序与解释来源）。 */
  count: number;
}

/** 按坐标得到的地点建议（`geo_reverse`；只会作为建议值，写库要用户确认）。 */
export interface GeoPlace {
  city: string;
  /** 一级行政区；数据里没有中文译名的国家会是英文名 */
  province: string | null;
  country: string;
  countryIso: string;
  /** 到城市中心的大圆距离（公里） */
  distanceKm: number;
}

/** 「库内已有值」的级联过滤：给城市建议时用国家/省缩小范围。空串视为没填。 */
export interface TextValueParents {
  country?: string | null;
  provinceState?: string | null;
  city?: string | null;
}

/** 标签词典里的一条（`app.db` 的 `tags` 表）。 */
export interface Tag {
  id: number;
  name: string;
  useCount: number;
}

/** 改完之后的状态。 */
export interface MarkResult {
  changed: number;
  skippedLocked: number[];
  undoLabel: string | null;
  redoLabel: string | null;
  canUndo: boolean;
  canRedo: boolean;
}

/** 回收站动作（移入 / 还原 / 真删）里失败的一个文件。 */
export interface DeleteFailure {
  path: string;
  reason: string;
}

/** 移入回收站的结果。 */
export interface RecycleResult {
  moved: number;
  blockedLocked: number[];
  alreadyGone: number;
  failed: DeleteFailure[];
}

/** 还原结果（`renamed` = 因原位被占而改名的张数）。 */
/** 移动结果（拖到目录行 / `Ctrl+X`+`Ctrl+V`）—— `store::relocate::MoveReport` 的镜像。 */
export interface MoveResult {
  moved: number;
  /** 因目标重名而整组改了名（`_01`）的张数 */
  renamed: number;
  failed: DeleteFailure[];
}

export interface RestoreResult {
  restored: number;
  renamed: number;
  failed: DeleteFailure[];
}

/** 真删 / 清空的结果。 */
export interface PurgeResult {
  purged: number;
  failed: DeleteFailure[];
}

/** 回收站概况（入口行「有内容才出现」+ 数量/占用）。 */
export interface RecycleSummaryView {
  count: number;
  bytes: number;
}

/** 旗标快照（当前库的）。 */
export interface FlagsView {
  total: number;
  picks: number[];
  rejects: number[];
}

/**
 * 深度空检查的结果（库内目录树 `⋯` 菜单：删除空目录）。
 *
 * `emptyDirCount` 是**递归**口径：`a/b/c` 全空时算 3 个（它们会一起被删掉）。
 */
export interface DirDeleteCheckView {
  /** 能不能删（= 看不见照片、看不见子目录、没有链接） */
  deletable: boolean;
  /** 本层 + `_RAW/` 里的照片数（解释「为什么不能删」） */
  photoCount: number;
  /** 可见子目录数（不递归） */
  visibleDirCount: number;
  /** 有符号链接（保守：算有东西） */
  hasLink: boolean;
}

/* ── 输入侧（前端 → Rust；不进契约文件，因为没有返回值那种「静默漂移」风险）── */

/** 筛选条件（字段都可省 = 不限）。 */
export interface BrowseFilter {
  /**
   * 星级**阈值**：`n` = 「n 星及以上」（人类 2026-09-19：选 3 星时 4/5 星也要出现）。
   * 不再是「精确等于某几档」—— 想看「没打星的」用文本/其他条件。
   */
  minRating?: number | null;
  colors?: string[];
  likes?: string[];
  locks?: number[];
  takenFrom?: number | null;
  takenTo?: number | null;
  cameras?: string[];
  lenses?: string[];
  isoFrom?: number | null;
  isoTo?: number | null;
  focalFrom?: number | null;
  focalTo?: number | null;
  tags?: number[];
  text?: string | null;
  /**
   * 旗标筛选（人类 2026-09-19）。
   *
   * 旗标**只活在内存里**（`store/flags.rs`），所以这里把 id 列表一起带上：
   * `pick` / `reject` ⇒ 只看这些 id；`none` ⇒ 看**除了**这些 id 之外的。
   * id 由 store 在发查询前按当前旗标集合填（界面只管 `mode`）。
   */
  flag?: { mode: "pick" | "reject" | "none"; ids?: number[] } | null;
  /** `"and"` / `"or"`（缺省 = `"and"`：人类 2026-09-19 定的口径）。 */
  combinator?: "and" | "or";
}

/** 排序。 */
export interface BrowseSort {
  key?: "takenAt" | "importedAt" | "fileName" | "rating" | "camera" | "deletedAt";
  desc?: boolean;
}

/** 一次浏览查询。 */
export interface BrowseQuery {
  repositoryId: string;
  scopePath?: string | null;
  filter?: BrowseFilter;
  sort?: BrowseSort;
  /** 查回收站（`true` = 只见回收站资产；`scopePath` 已是 `recycle/...` 前缀）。 */
  recycle?: boolean;
}

/** 标记动作（对应 Rust 的 `MarkActionDto`，serde 用 `kind` 做标签）。 */
/**
 * 右栏里**可编辑的文字字段**（与 Rust 的 `marking::TextField` 一一对应）。
 *
 * 用联合类型而不是 `string`：后端只认这几个名字，写错了编译器当场报错
 * （IPC 那边收到不认识的名字会明确报错，不会静默忽略）。
 */
export type EditableTextField =
  | "author"
  | "description"
  | "country"
  | "provinceState"
  | "city"
  | "sublocation";

export type MarkAction =
  | { kind: "rating"; value: number }
  | { kind: "color"; value: string | null }
  | { kind: "like"; value: string | null }
  | { kind: "lock"; value: number }
  | { kind: "attachTags"; tagIds: number[] }
  | { kind: "detachTags"; tagIds: number[] }
  | { kind: "photoTags"; edits: { name: string; manual: boolean | null; masked: boolean | null }[] }
  /** 改右栏里可编辑的文字字段（空串 = 清空） */
  | { kind: "setText"; field: EditableTextField; value: string }
  /** 按 GPS 填入地理三项（只填空字段，三项一步撤销） */
  | {
      kind: "setGeo";
      country: string | null;
      provinceState: string | null;
      city: string | null;
    };

/**
 * 数据库升级通知（`db://migration` 事件的载荷）。
 *
 * 一次升级有头有尾：`running: true` 弹阻塞遮罩、`false` 撤掉
 * （**失败也会发 `false`**，所以界面不会卡在遮罩里）。
 */
export interface MigrationNotice {
  /** 每次升级的唯一 u64 编号，以十进制字符串传输 */
  id: string;
  /** 库的种类：`app` / `catalog` / `thumbs` */
  kind: "app" | "catalog" | "thumbs";
  /** 中文名（提示文案直接用，界面不自己拼） */
  label: string;
  /** 升级前的 schema 版本 */
  from: number;
  /** 升级后的 schema 版本 */
  to: number;
  /** `true` = 开始（弹遮罩）；`false` = 结束（撤遮罩） */
  running: boolean;
}

/** 活动升级的完整快照；事件与查询共用同一 DTO。 */
export interface MigrationSnapshot {
  revision: string;
  active: MigrationNotice[];
}

/** 「重建数据」的结果（齿轮弹窗里那句摘要用它）。 */
export type RebuildPhase = "scan" | "apply" | "metadata" | "counts" | "done";

/** 「重建数据」的实时事件（只陈述事实，界面按当前语言组织句子）。 */
export interface RebuildProgress {
  repositoryId: string;
  phase: RebuildPhase;
  done: number;
  total: number;
}

/** 「重建数据」的结果（齿轮弹窗里那句摘要用它）。 */
export interface RebuildReport {
  /** 扫到多少文件。 */
  scanned: number;
  /** 新登记进来的文件（磁盘上有、库里没记录）。 */
  registered: number;
  /** 新标记为「磁盘上找不到」的。 */
  missing: number;
  /** 之前找不到、这次又出现的。 */
  returned: number;
  /** 路径变了但认出来的。 */
  renamed: number;
  /** 补上元数据的资产数（老库那批没有 EXIF 的）。 */
  metadataFilled: number;
  /** 重建后的**相片数量**。 */
  photosCount: number;
  /** 重建后的**图片数量**。 */
  imagesCount: number;
}

/* ══════════════════════════════════════════════════════════════
 * 编辑视口（M3：洞口契约 + 渲染线程）
 * ══════════════════════════════════════════════════════════════ */

/** 一个矩形。**字段名带单位**：`holeCss` 是 CSS 像素、`holePhysical` 是物理像素。 */
export interface RectView {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 一个尺寸（CSS 像素）。 */
export interface SizeView {
  width: number;
  height: number;
}

/**
 * 洞口底色（sRGB 8bit，就是 `getComputedStyle` 报上来的那个值）。
 *
 * 它是**主题相关的**（深色/浅色两套令牌），所以由前端读完报过来 ——
 * Rust 不需要认识主题，只负责把它画在照片没盖住的地方。
 */
export interface BackdropView {
  r: number;
  g: number;
  b: number;
}

/** `editor_set_viewport` / `editor_viewport_state` 的返回（W1 的洞口契约）。 */
export interface EditorViewportState {
  /** 前端报上来的 CSS 像素洞口 */
  holeCss: RectView | null;
  /** Rust 按 DPR 换算出的物理像素洞口（与 CSS 值一比就知道 DPR 有没有对上） */
  holePhysical: RectView | null;
  dpr: number;
  viewportCss: SizeView;
  /** 洞口底色 */
  backdrop: BackdropView;
  /** 底色是不是前端报上来的（`false` = Rust 用了兜底色 —— 说明主题色没报上来） */
  backdropReported: boolean;
  /** 已经收到过几次上报（诊断：一直不涨说明前端没报） */
  updates: number;
}

/** 取图档位：屏幕档（内嵌预览）/ 全尺寸（1:1）。 */

/** 像素从哪来（RAW 的两条路在这一项上分得开）。 */
export type EditorPixelOrigin = "bitmap" | "raw-embedded-preview" | "raw-decoded";

/** 解码状态。 */
export type EditorDecodeState = "idle" | "loading" | "ready" | "error";

/**
 * 渲染线程的状态快照（前端每 250ms 轮询一次）。
 *
 * 两个用途：**握手**（`ready` + `paintedPath` 决定洞口那条 DOM 链要不要透明）
 * 与**上报**（`restarts` / `lastError`：渲染线程崩过但爬起来了，界面必须能看见）。
 */
/**
 * **编辑基准**：这次编辑拿哪个当底（人类 2026-09-24 定：总览图下可切，**默认 RAW**）。
 *
 * 它不是「显示哪个 issue」，而是「编辑落在哪个文件上」——
 * 将来每个 issue 会带上「基于 sooc / 基于 raw 编辑」的标签（`.agents/memory/FUTURE.md`）。
 */
export type DevelopEditBase = "sooc" | "raw";

/**
 * `develop_edit_target` 的返回：实际会编辑哪个文件 + 两侧各有没有可用文件。
 *
 * `hasBitmap` / `hasRaw` 是给界面**禁用**切不过去的那一侧用的 ——
 * 否则用户点一下「SOOC」什么都没变，只会以为按钮坏了。
 */
export interface DevelopEditTarget {
  /** 实际会编辑的文件（绝对路径）；`null` = 没有可编辑的文件 */
  path: string | null;
  /** 有可用的位图（SOOC 那一侧）吗 */
  hasBitmap: boolean;
  /** 有可用的 RAW 吗 */
  hasRaw: boolean;
  /** 实际选到的文件一侧；缺源回退时要与按钮和 issue 来源一致。 */
  actualBase: DevelopEditBase | null;
}

/**
 * **显影参数**的 IPC 载荷（与 Rust 侧 `DevelopParamsDto` 逐字对应）。
 *
 * 三条口径：
 *
 * * `values` —— **只装与基线不同的项**（与 DB 同一口径：没动过的项不出现）；
 * * `asShotTemperature` —— 这张照片的拍摄色温（K），色温拉杆的基线；读不到给 `null`；
 * * `curves` —— 通道（`rgb` / `r` / `g` / `b`）→ 控制点 `[[x, y], …]`（归一化 0..1），
 *   只装动过的通道（恒等的不发）。
 */
export interface DevelopParamsPayload {
  color?: import("./color.ts").PhotoColorState | null;
  values: Record<string, number>;
  asShotTemperature: number | null;
  curves: Record<string, [number, number][]>;
  /**
   * **手指还按在滑杆 / 曲线上**（人类 2026-09-24）。
   *
   * Rust 侧据此选渲染档：拖动中**一律预览档**（缩到屏幕尺寸再算像素，
   * 哪怕在 1:1 也不做全尺寸）；松手那一下按缩放重新算（要全尺寸就给全尺寸）。
   * 缺省 `false`（老调用方 / 单测不传这个字段也是合法的）。
   */
  interactive: boolean;
  /** 镜头配置文件（`null` = 未选择；`"none"` = 显式关掉；否则是 `maker|model`） */
  lensProfile: string | null;
  /** RAW 基础曲线快照，仅 RAW 编辑时发送。 */
  baseCurvePoints: [number, number][] | null;
  /** 应用层链（有序；空 = 没有 LUT）。总开关是 `lutEnabled`。 */
  lutChain?: import("./editor.ts").LutLayer[] | null;
  lutEnabled?: boolean | null;
  /** 配置文件那一半的开关（`null` = 默认开；**手动三根拉杆不受它影响**） */
  lensEnabled: boolean | null;
  /** 降噪方式（`null` = 快速档） */
  nrMethod: DevelopNrMethod | null;
  geometry: EditGeometry | null;
  /** **默认层之外的编辑区层**（空 = 只有默认层；退化时 Rust 走快路径）。 */
  areas: import("./editor.ts").Area[];
  /** 默认层在层列表里的位置（没有额外层时是 `null`）。 */
  defaultIndex: number | null;
  /**
   * **开发期**：控制点容差 → 权重的临时覆盖（`dev/MaskDebugDialog`）。
   * 生产构建不会发它（那条分支被摇掉）；`null` / 缺省 = 用 Rust 侧的固化常量。
   */
  maskDebug?: import("../lib/mask-debug.ts").MaskRuntimeConfig | null;
  /**
   * **开发期**：快速档降噪用哪套实现（`dev/DenoiseDebugDialog`）。
   * 生产构建不会发它；`null` / 缺省 = 产品默认（保边 CPU）。
   */
  denoiseDebug?: import("../lib/denoise-debug.ts").DenoiseBackend | null;
}

/** 降噪方式（编辑栈的一级；`"high"` = BM3D 高质量档，后台任务）。 */
export type DevelopNrMethod = "fast" | "high";

/**
 * 镜头配置文件（lensfun 库里的一支镜头）。
 *
 * `key` 是稳定键（`maker|model`）—— 存进编辑栈的是它，不是序号。
 */
export interface LensProfile {
  key: string;
  maker: string;
  model: string;
  /** 投影类型是矩形吗（鱼眼 / 全景的**几何**校正本轮不做，界面要写明） */
  rectilinear: boolean;
  focalMin: number;
  focalMax: number;
}

/** 这张照片的镜头匹配状态（自动识别 + 下拉候选）。 */
export interface LensMatch {
  /** 成功返回时库已就绪；请求失败与等待状态由独立请求状态表达。 */
  ready: boolean;
  /** 自动识别到的配置文件（没有就是 `null` —— **不猜**） */
  detected: LensProfile | null;
  /** EXIF 里的镜头字符串（拿它解释「为什么没匹配到」） */
  lensName: string | null;
  focalMm: number | null;
  /** 下拉候选（自动匹配的排第一；库里没有就空） */
  candidates: LensProfile[];
  warnings: string[];
}

/** 编辑栈里**不是参数也不是曲线**的那几项（落库与回读都用这个形状）。 */
/** W5 无损成片几何；crop 是按原图宽高归一化的旋转后水平画框。 */
export interface EditGeometry {
  rotation: number;
  crop: { x: number; y: number; width: number; height: number } | null;
  /** 上次确认裁切时的面板配置；旧记录没有此字段。 */
  cropRatio?: { id: string; width: number; height: number } | null;
}

/** 自动调整产生的可恢复基线；不包含用户曲线、LUT 或几何。 */
export interface AutoAdjustBaseline {
  values: Record<string, number>;
  lensProfile: string | null;
  lensEnabled: boolean | null;
  nrMethod: DevelopNrMethod | null;
}

export interface DevelopSettings {
  color?: import("./color.ts").PhotoColorState | null;
  autoAdjust?: AutoAdjustBaseline | null;
  sourceBase?: DevelopEditBase;
  asShotK?: number | null;
  baseCurveProfile?: string | null;
  baseCurvePoints?: [number, number][] | null;
  /** 应用层链（有序；空 = 没有 LUT）。总开关是 `lutEnabled`。 */
  lutChain?: import("./editor.ts").LutLayer[] | null;
  lutEnabled?: boolean | null;
  lensProfile?: string | null;
  lensEnabled?: boolean | null;
  nrMethod?: DevelopNrMethod | null;
  geometry?: EditGeometry | null;
  /** **默认层之外的编辑区层**（空 = 只有默认层）。 */
  areas?: import("./editor.ts").Area[] | null;
  /** 默认层在层列表里的位置（0-based；没有额外层时为 `null`）。 */
  defaultIndex?: number | null;
}

export interface EditorRenderState {
  displayColor: import("./color.ts").DisplayPresentation | null;
  nrPending: boolean;
  nrError: string | null;
  referenceReady: boolean;
  referenceBase: "sooc" | "raw" | `issue:${number}` | null;
  comparing: boolean;
  compareLineCss: number | null;
  /** 会话在（渲染线程活着） */
  bound: boolean;
  /** 编辑任务与派生后台任务的 scope id；旧后端/测试桩可省略。 */
  sessionId?: number;
  /** 渲染器建起来了（surface + 设备齐了） */
  ready: boolean;
  /** 适配器与后端（诊断：真机上一眼看出跑的是 DX12 还是 Vulkan） */
  adapter: string;
  /** surface 的物理像素尺寸 */
  surface: SizeView;
  /** 渲染器正在用的 DPR（WebView 的，不是 native scale） */
  dpr: number;
  holeCss: RectView | null;
  holePhysical: RectView | null;
  backdrop: BackdropView;
  /** 当前装上纹理的那张照片 */
  photoPath: string | null;
  /** **真的画出来过**的那张（前端据此把洞口那条 DOM 链切成透明） */
  paintedPath: string | null;
  /** 图像尺寸（图像像素） */
  image: SizeView | null;
  originalImage: SizeView | null;
  toolBoxCss: RectView | null;
  toolRevision: number;
  origin: EditorPixelOrigin | null;
  /** 非交互显影帧的直方图；拖动时保持上次统计。 */
  histogram: import("../lib/histogram.ts").HistogramCounts | null;
  /** **拍摄色温估计**（K）—— 色温拉杆的基线（`AGENTS.md` §11.5）；读不到就是 `null` */
  asShotTemperature: number | null;
  /** 收到过几次显影参数（与 `appliedParamsRev` 比就知道「我发的那次算完没有」） */
  paramsRev: number;
  /** 已经画到屏幕上的那一次参数 */
  appliedParamsRev: number;
  /** 最近一次**管线**耗时（毫秒）—— 诊断与性能基线 */
  developMs: number | null;
  /** 最近一次**解码**耗时（毫秒；只有换照片那一次有值） */
  decodeMs: number | null;
  /** 当前编辑帧派生小图的身份；旧后端/测试桩可省略。 */
  derivedPath?: string | null;
  derivedRevision?: number;
  /**
   * **图像像素 → 洞口内 CSS 像素**的仿射矩阵 `[a, b, c, d, e, f]`（覆盖层专用）。
   *
   * 语义与 CSS 的 `matrix()` 完全一致：`css_x = a·px + c·py + e`。
   * 覆盖层把子元素写成**图像像素坐标**再整层套上它 —— 视口数学只有 Rust 一份。
   */
  overlayTransform: [number, number, number, number, number, number] | null;
  /** 图像像素 → CSS 的缩放（= zoom / dpr）；覆盖层用它把标记尺寸钉在屏幕像素上 */
  overlayScale: number;
  /** 图像旋转（度）；标记反向旋转才不跟着图转 */
  overlayRotation: number;
  zoom: number;
  panX: number;
  panY: number;
  fitMode: "fit" | "fill" | "oneToOne" | "free";
  rotation: number;
  drawnFrames: number;
  /** 监督器重启过几次（>0 = 崩过但爬起来了） */
  restarts: number;
  decode: EditorDecodeState;
  decodeError: string | null;
  /** 最近一次命中测试（图像像素） */
  lastHit: { x: number; y: number } | null;
  /** **当前**错误（恢复出图后会被清掉） */
  lastError: string | null;
  /** 近期事件（重启 / 设备丢失 / 恢复） */
  history: string[];
}

/**
 * 视口意图（前端**只发意图**，坐标数学全在 Rust）。
 *
 * `x` / `y` 是 **CSS 窗口坐标**（`clientX/clientY`）—— **不**减洞口原点、不乘 DPR：
 * 那两步是 Rust 的活（`AGENTS.md` §6.1 红线 2）。
 *
 * `zoomBy` / `toggleFit` 是**不给坐标**的意图（按钮与快捷键）：
 * 锚点（洞口中心）与「现在是哪一档」都只有 Rust 知道。
 */
export type EditorViewportIntent =
  | { kind: "zoomAt"; x: number; y: number; factor: number }
  | { kind: "zoomBy"; factor: number }
  | { kind: "pan"; dx: number; dy: number }
  | { kind: "fit"; mode: "fit" | "fill" | "oneToOne" | "free" }
  | { kind: "toggleFit" }
  | { kind: "reset" }
  | { kind: "hitTest"; x: number; y: number }
  | { kind: "setCompare"; enabled: boolean }
  | { kind: "comparePointer"; phase: "down" | "move" | "up" | "cancel"; x: number; y: number }
  | { kind: "setTool"; tool: "crop" | "rotate" | null; initialRatio: number | null }
  | { kind: "setReferenceBase"; base: "sooc" | "raw"; sequence: number }
  | { kind: "setCropRatio"; ratio: number | null }
  | { kind: "setRotation"; degrees: number }
  | { kind: "toolPointer"; phase: "down" | "move" | "up" | "cancel"; x: number; y: number };

/* ══════════════════════════════════════════════════════════════
 * 全屏看图（另一扇窗口，沉浸式）
 * ══════════════════════════════════════════════════════════════ */

/** 全屏页需要的一张照片（与 `lib/fullscreen-target.ts` 的形状一致）。 */
export interface FullscreenItem {
  exportVariant?: {repositoryId:string;reference:{assetId:number;variant:string};captured?:import("../lib/export-model.ts").VariantSnapshot};
  id: string;
  /** 绝对路径（`view_image` 直接吃它） */
  path: string;
  fileName: string;
}

/** 一次全屏会话的清单与当前下标（Rust 侧持有，页面取一次 + 订阅事件）。 */
export interface FullscreenPayload {
  /**
   * 单调递增的版本号：页面**只应用版本更大的包**。
   *
   * 挂载时的「取一次清单」与后来的「事件推新清单」可能乱序到达，
   * 没有它的话初始读取会用**旧清单覆盖新清单**（症状：换图后显示的还是上一张）。
   */
  revision: number;
  items: FullscreenItem[];
  index: number;
}
