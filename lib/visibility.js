function publishedWhere() {
  return { status: 'published', publishedAt: { lte: new Date() } };
}

function publicCreatorWhere() {
  return { OR: [
    { authUserId: null, projects: { some: publishedWhere() } },
    { authUserId: { not: null }, applications: { some: { status: 'approved' } } },
  ] };
}

module.exports = { publishedWhere, publicCreatorWhere };
