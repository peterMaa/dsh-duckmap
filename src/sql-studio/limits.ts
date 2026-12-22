/**
 * SQL Console 常量与限制（host 侧；与客户端约定共享的部分以纯数字/字符串导出）。
 * SQL Console limits & constants (host side; shared contract values exported as plain numbers/strings).
 */

/** 单查询默认超时（ms）。 / Default per-query timeout (ms). */
export const STUDIO_QUERY_TIMEOUT_MS = 30_000
/** 单查询超时允许范围（ms）。 / Allowed query timeout range (ms). */
export const STUDIO_QUERY_TIMEOUT_MIN_MS = 5_000
export const STUDIO_QUERY_TIMEOUT_MAX_MS = 120_000
/** 结果默认 / 硬上限行数。 / Default and hard result row cap. */
export const STUDIO_MAX_RESULT_ROWS = 50_000
export const STUDIO_DEFAULT_RESULT_ROWS = 10_000
/** 结果响应字节预算（48MB）。 / Result response byte budget (48MB). */
export const STUDIO_MAX_RESULT_BYTES = 48 * 1024 * 1024
/** SQL 文本字节上限（200KB）。 / SQL text byte cap (200KB). */
export const STUDIO_MAX_SQL_BYTES = 200_000
/** 小矢量图层懒物化要素上限。 / Max feature count for lazy materialization of small vector layers. */
export const STUDIO_MAX_SYNC_LAYER_FEATURES = 100_000
/** 外部文件挂载数量上限。 / Max external mounts per session. */
export const STUDIO_MAX_MOUNTS = 30

/** 附加只读数据库数量上限 / 每个数据库展示表数量上限。 / Max attached read-only databases and listed tables per database. */
export const STUDIO_MAX_ATTACHED_DATABASES = 10
export const STUDIO_MAX_ATTACHED_TABLES = 200
/** Excel 文件大小 / 行数上限。 / Excel file size & row caps. */
export const STUDIO_MAX_XLSX_BYTES = 64 * 1024 * 1024
export const STUDIO_MAX_XLSX_ROWS = 500_000
/** `.duckdb` 文件大小上限（仅检查存在，不复制）。 / `.duckdb` file size cap (existence-only check, no copy). */
export const STUDIO_MAX_DUCKDB_BYTES = 4 * 1024 * 1024 * 1024
/** 每会话服务配置上限 / 服务缓存上限。 / Per-session service config cap and service cache caps. */
export const STUDIO_MAX_SERVICES = 20
export const STUDIO_MAX_SERVICE_CACHES = 8
export const STUDIO_MAX_SERVICE_CACHE_ROWS = 150_000
/** 服务缓存 TTL（15 分钟）。 / Service cache TTL (15 minutes). */
export const STUDIO_SERVICE_TTL_MS = 15 * 60_000
/** 在线服务抓取限制。 / Online service fetch limits. */
export const STUDIO_SERVICE_DEFAULT_ROW_CAP = 10_000
export const STUDIO_SERVICE_MIN_ROW_CAP = 100
export const STUDIO_SERVICE_MAX_ROW_CAP = 50_000
export const STUDIO_WFS_PAGE_SIZE = 1_000
export const STUDIO_SERVICE_MAX_PAGE_SIZE = 1_000
export const STUDIO_ARCGIS_MAX_PAGE_SIZE = 2_000
export const STUDIO_CAPABILITIES_MAX_BYTES = 4 * 1024 * 1024
export const STUDIO_DESCRIBE_MAX_BYTES = 2 * 1024 * 1024
export const STUDIO_SERVICE_MAX_RESPONSE_BYTES = 32 * 1024 * 1024
export const STUDIO_SERVICE_REQUEST_TIMEOUT_MS = 15_000
export const STUDIO_SERVICE_PROBE_TIMEOUT_MS = 8_000
export const STUDIO_SERVICE_LOAD_DEADLINE_MS = 60_000
export const STUDIO_MAX_CONCURRENT_SERVICE_LOADS = 2
/** 几何预览要素上限（items/geometry）。 / Geometry preview feature cap (items/geometry). */
export const STUDIO_MAX_GEOMETRY_PREVIEW = 2_000
/** 结果图层名 / 标识片段上限。 / Max elements for geometry preview etc. */
export const STUDIO_MAX_FEATURES_PER_PAGE = 10_000
/** 文件浏览目录项上限。 / Directory entry cap for workspace browser. */
export const STUDIO_FS_LIST_LIMIT = 2_000
/** 工作区内置临时目录清理年龄（24h）。 / Age threshold for stale session temp dir cleanup (24h). */
export const STUDIO_TMP_CLEANUP_AGE_MS = 24 * 60 * 60 * 1000
/** 请求体大小上限（常规 POST 路由）。 / Body size caps for POST routes. */
export const STUDIO_MAX_QUERY_BODY_BYTES = 512 * 1024
export const STUDIO_MAX_SMALL_BODY_BYTES = 64 * 1024
export const STUDIO_MAX_MOUNT_BODY_BYTES = 16 * 1024
export const STUDIO_MAX_SERVICE_BODY_BYTES = 16 * 1024
export const STUDIO_MAX_WMS_BODY_BYTES = 16 * 1024
/** WMS 点查文本上限（64KB）。 / WMS point query text cap (64KB). */
export const STUDIO_WMS_TEXT_MAX_BYTES = 64 * 1024
/** WMS 点查返回要素上限。 / WMS point query max features. */
export const STUDIO_WMS_MAX_FEATURES = 50
/** 单要素几何坐标点上限（GML 解析防爆）。 / Max coordinates per feature geometry (GML parser guard). */
export const STUDIO_MAX_GEOM_POINTS_PER_FEATURE = 50_000
/** 文档工作文件（.sql/.nb/.dash）相关限制。 / Studio document file (.sql/.nb/.dash) limits. */
export const STUDIO_MAX_FILE_WRITE_BODY_BYTES = 8 * 1024 * 1024
export const STUDIO_MAX_FILES_STAT = 200
export const STUDIO_FILES_DISCOVERY_DEPTH = 4
export const STUDIO_FILES_LIST_LIMIT = 2_000
/** SQL Console HTTP 路由错误码 → HTTP 状态映射在 routes-sqlstudio.ts。 / Error code -> HTTP status mapping lives in routes-sqlstudio.ts. */
