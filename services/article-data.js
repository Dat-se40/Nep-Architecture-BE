function articleData({ slug, content, coverId, ...fields }, publishedAt) {
  return {
    ...fields, coverId: coverId ? BigInt(coverId) : null, sections: [{ markdown: content }],
    readingTime: `${Math.max(1, Math.ceil(content.split(/\s+/).length / 220))} phút đọc`,
    publishedAt: fields.status === 'published' ? publishedAt || new Date() : null,
  };
}

module.exports = { articleData };
