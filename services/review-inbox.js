const { pageResult } = require('./designer-applications');

module.exports = async function reviewInbox(db, query) {
  const { page, pageSize, category = null, status = null } = query;
  // Page the two queues together. Keep the total even for an empty page.
  const rows = await db.$queryRaw`
    WITH inbox AS (
      SELECT id, 'applications' AS category, data->>'displayName' AS title,
             data->>'applicantName' AS author, data->>'city' AS city, status, submitted_at
      FROM nep.designer_applications
      UNION ALL
      SELECT r.id, 'publish', r.snapshot->>'name', c.name, r.snapshot->>'city', r.status, r.submitted_at
      FROM nep.publish_requests r
      JOIN nep.designer_projects p ON p.id = r.project_id
      JOIN nep.creators c ON c.id = p.creator_id
    ), filtered AS (
      SELECT * FROM inbox
      WHERE (${category}::text IS NULL OR category = ${category})
        AND (${status}::text IS NULL OR status = ${status})
    )
    SELECT totals.total, entries.*
    FROM (SELECT count(*)::int AS total FROM filtered) totals
    LEFT JOIN (
      SELECT * FROM filtered ORDER BY submitted_at DESC, category, id
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    ) entries ON true
    ORDER BY submitted_at DESC, category, id`;
  return pageResult(rows.filter(row => row.id), rows[0].total, query,
    ({ total, submitted_at, ...entry }) => ({ ...entry, submittedAt: submitted_at.toISOString() }));
};
