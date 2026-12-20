// One update per review. Later edits to a draft must not change the submitted name or time.
module.exports = async function designerNotifications(db, userId) {
  const items = await db.$queryRaw`
    SELECT * FROM (
      SELECT r.id, r.project_id AS "projectId", r.snapshot->>'name' AS title,
             r.version, r.status, r.review_reason AS reason,
             COALESCE(r.reviewed_at, r.submitted_at) AS "occurredAt"
      FROM nep.publish_requests r
      JOIN nep.designer_projects p ON p.id = r.project_id
      JOIN nep.creators c ON c.id = p.creator_id
      WHERE c.auth_user_id = ${userId}::uuid
      UNION ALL
      SELECT id, NULL, data->>'displayName', NULL, status, review_reason,
             COALESCE(reviewed_at, submitted_at)
      FROM nep.designer_applications
      WHERE auth_user_id = ${userId}::uuid AND status = 'approved'
    ) updates
    ORDER BY "occurredAt" DESC, id
    LIMIT 20`;
  return { items };
};
