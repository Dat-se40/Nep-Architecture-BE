const assert = require('node:assert/strict');
const test = require('node:test');
const api = require('../docs/openapi');

test('OpenAPI references resolve and distinguish public reads from protected Designer operations', () => {
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.$ref) {
      assert.ok(value.$ref.startsWith('#/'));
      let target = api;
      for (const key of value.$ref.slice(2).split('/')) target = target?.[key];
      assert.ok(target, `Unresolved reference: ${value.$ref}`);
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(api);
  assert.deepEqual(api.paths['/api/auth/me'].get.responses[200].content['application/json'].schema.properties.user.properties.role.enum, ['admin', 'designer', 'member']);
  for (const path of ['/api/designers', '/api/designers/{id}', '/api/media/approved/{id}']) assert.equal(api.paths[path].get.security, undefined);
  for (const path of ['/api/designer/projects', '/api/admin/publish-requests', '/api/designers/me']) assert.deepEqual(api.paths[path].get.security, [{ bearerAuth: [] }]);
  assert.equal(api.components.schemas.DesignerDraft.properties.name.minLength, undefined);
  assert.equal(api.components.schemas.PublishRequest.properties.snapshot.properties.story.minLength, 30);
  assert.ok(api.paths['/api/admin/projects'].post.responses[422]);
  assert.ok(api.paths['/api/designer/projects'].post.responses[422]);
});
