/** 仅接受固定列名。按主键匹配域名及每一级父域，避免每行扫描整张黑名单。 */
export function notBlacklisted(host: "site.source_host" | "j.source_host" | "r.referrer_host" | "?") {
  return `NOT EXISTS (
    WITH RECURSIVE suffix(domain) AS (
      SELECT ${host}
      UNION ALL SELECT substr(domain, instr(domain, '.') + 1) FROM suffix WHERE instr(domain, '.') > 0
    )
    SELECT 1 FROM suffix WHERE domain IN (SELECT domain FROM backlink_domain_blacklist)
  )`;
}
