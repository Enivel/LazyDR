import { createRequire } from "node:module";
import initSqlJs from "sql.js";
import { LinkStore } from "./store.js";

const require = createRequire(import.meta.url);
const SQL = await initSqlJs({ locateFile: () => require.resolve("sql.js/dist/sql-wasm.wasm") });

/** In-memory database with the backlink tables the link store reads from. */
export function setup(options: { community?: boolean } = {}) {
  // 单元测试默认禁用云端同步，防止把测试样例站点推送到线上 Cloudflare D1
  process.env.SEO_CLOUD_URL = "";
  const db = new SQL.Database();
  db.run(`
    CREATE TABLE backlink_records (id INTEGER PRIMARY KEY, run_id TEXT, target_url TEXT, target_host TEXT, source_url TEXT, source_host TEXT, anchor_text TEXT, authority_score INTEGER, page_score INTEGER, source_title TEXT, first_seen TEXT, last_seen TEXT, raw_json TEXT);
    CREATE TABLE backlink_domain_analysis (source_host TEXT PRIMARY KEY, status TEXT, link_type_tag_id INTEGER, reusable_placement INTEGER, summary TEXT);
    CREATE TABLE backlink_link_type_tags (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE backlink_domain_blacklist (id INTEGER PRIMARY KEY, domain TEXT);
    CREATE TABLE backlink_comment_outlinks (id INTEGER PRIMARY KEY, source_host TEXT, source_url TEXT, outlink_url TEXT, outlink_host TEXT, anchor_text TEXT);
    CREATE TABLE outreach_tasks (id TEXT PRIMARY KEY, name TEXT, project_summary TEXT, landing_page_url TEXT, sender_email TEXT, status TEXT, created_at TEXT, updated_at TEXT, image_url TEXT, project_assets_json TEXT);
    CREATE TABLE outreach_task_targets (id INTEGER PRIMARY KEY, task_id TEXT, source_host TEXT, source_url TEXT, status TEXT, submitted_at TEXT);
    INSERT INTO backlink_link_type_tags VALUES (2,'博客评论外链');
    INSERT INTO backlink_records (run_id,target_url,target_host,source_url,source_host,anchor_text,authority_score,first_seen,last_seen) VALUES
      ('r','https://rival.com','rival.com','https://blog.example.com/post','blog.example.com','rival',10,'x','x'),
      ('r','https://rival.com','rival.com','https://news.example.org/a','news.example.org',NULL,5,'x','x'),
      ('r','https://rival.com','rival.com','https://spam.bad.net/a','spam.bad.net',NULL,5,'x','x'),
      ('r','https://rival.com','rival.com','https://dir.example.net/add','dir.example.net',NULL,5,'x','x');
    INSERT INTO backlink_domain_analysis VALUES ('blog.example.com','completed',2,1,'评论区'),('news.example.org','completed',NULL,0,'新闻正文');
    INSERT INTO backlink_domain_blacklist (domain) VALUES ('bad.net');
    INSERT INTO outreach_tasks VALUES ('p1','Zeta',NULL,'https://zeta.example',NULL,'active','2026-01-01 00:00:00','2026-01-01 00:00:00',NULL,NULL);
    INSERT INTO outreach_tasks VALUES ('p2','Other',NULL,'https://other.example',NULL,'active','2026-01-01 00:00:00','2026-01-01 00:00:00',NULL,NULL);
    INSERT INTO backlink_comment_outlinks (source_host,source_url,outlink_url,outlink_host) VALUES ('dir.example.net','https://dir.example.net/x','https://zeta.example/','zeta.example');
  `);
  const store = new LinkStore(db, () => undefined);
  // 空配置现在会自动登记。除带模拟公共库的专项测试外，在启动之前明确关闭同步。
  if (!options.community) store.setMeta("cloud_sync_enabled", "0");
  store.init();
  return { db, store };
}
