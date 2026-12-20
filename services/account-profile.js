const select = { displayName: true, bio: true };

function initialName(user) {
  const name = [user.user_metadata?.display_name, user.user_metadata?.full_name, user.email?.split('@')[0]]
    .find(value => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value));
  return (name?.trim() || 'Bạn của Nép').slice(0, 60).replace(/[\uD800-\uDBFF]$/, '');
}

async function getProfile(db, user) {
  const row = await db.profile.findUnique({ where: { id: user.id }, select });
  return { name: row?.displayName ?? initialName(user), bio: row?.bio ?? '', persisted: Boolean(row) };
}

async function importProfile(db, user, { name, bio }) {
  // Two browsers can import concurrently. The first stored profile wins.
  await db.profile.createMany({ data: [{ id: user.id, displayName: name, bio }], skipDuplicates: true });
  return getProfile(db, user);
}

async function saveProfile(db, user, { name, bio }) {
  // One atomic upsert. Independent edits from other devices keep their own field.
  const changes = { displayName: name, bio };
  const row = await db.profile.upsert({
    where: { id: user.id },
    create: { id: user.id, displayName: name ?? initialName(user), bio: bio ?? '' },
    update: changes,
    select,
  });
  return { name: row.displayName, bio: row.bio, persisted: true };
}

module.exports = { getProfile, saveProfile, importProfile };
