const { pageResult } = require('./designer-applications');

module.exports = async function reviewInbox(db, query) {
  const { page, pageSize, category = null, status = null } = query;
  // Contact IDs are bigint, while review IDs are UUIDs. Keep both lossless as text.
  const rows = await db.$queryRaw`
    WITH inbox AS (
      SELECT id::text AS id, 'applications' AS category, data->>'displayName' AS title,
             data->>'applicantName' AS author, data->>'city' AS city, status, submitted_at
      FROM nep.designer_applications
      UNION ALL
      SELECT r.id::text, 'publish', r.snapshot->>'name', c.name, r.snapshot->>'city', r.status, r.submitted_at
      FROM nep.publish_requests r
      JOIN nep.designer_projects p ON p.id = r.project_id
      JOIN nep.creators c ON c.id = p.creator_id
      UNION ALL
      SELECT id::text, 'contact', COALESCE(subject, 'Liên hệ'), name, NULL,
             CASE WHEN handled_at IS NULL THEN 'new' ELSE 'handled' END, created_at
      FROM nep.contact_messages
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
